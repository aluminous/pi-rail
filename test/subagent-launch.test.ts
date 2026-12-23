// pi-subagents' subagent_launch review (src/subagent-launch.ts and
// reviewSubagentLaunch in src/interceptor.ts): host commands go through the
// bash pipeline as unsandboxed actions, the output file through the write
// pipeline, and any blocked part blocks the whole launch.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RailBackend } from "../src/backends/types.ts";
import type { CompleteFn } from "../src/classifier.ts";
import { interceptToolCall } from "../src/interceptor.ts";
import { createRuntimeState } from "../src/state.ts";
import { effectiveLaunchCommand, parseSubagentLaunch } from "../src/subagent-launch.ts";
import { makeFixtureDir, testConfig } from "./helpers.ts";

const fixture = makeFixtureDir();
after(() => fixture.cleanup());
const cwd = path.join(fixture.dir, "project");
mkdirSync(cwd, { recursive: true });
const MODEL = "openrouter/anthropic/claude-haiku-4.5";

function ctxWith(answers?: string[]) {
  const prompts: string[] = [];
  const ctx = {
    cwd,
    hasUI: answers !== undefined,
    mode: "rpc",
    aborted: false,
    abort() {
      ctx.aborted = true;
    },
    ui: {
      notify() {},
      select: async (prompt: string) => {
        prompts.push(prompt);
        return answers?.shift() ?? "Deny";
      },
      input: async () => undefined,
    },
    modelRegistry: {
      getAvailable: () => [],
      find: () => ({ provider: "openrouter", id: "anthropic/claude-haiku-4.5" }),
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
    },
    sessionManager: { getBranch: () => [] },
    signal: undefined,
  };
  return { ctx: ctx as unknown as ExtensionContext & { aborted: boolean }, prompts };
}

/** Scripted reviewer calls that record what they were shown. */
function reviewer(script: string[] = []) {
  const seen = { calls: 0, prompts: [] as string[] };
  const complete = (async (_model: unknown, context: { messages?: Array<{ content: unknown }> }) => {
    seen.calls++;
    seen.prompts.push(JSON.stringify(context?.messages ?? context));
    const step = script.shift();
    if (step === undefined) throw new Error("scripted complete exhausted");
    return { role: "assistant", stopReason: "stop", content: [{ type: "text", text: step }], usage: { input: 10, output: 5 }, timestamp: Date.now() };
  }) as unknown as CompleteFn;
  return { complete, seen };
}

function railState(edit?: (config: ReturnType<typeof testConfig>) => void) {
  const state = createRuntimeState();
  state.config = testConfig((c) => {
    c.classifier.enabled = true;
    c.classifier.model = MODEL;
    c.classifier.judgeModel = MODEL;
    c.filesystem.allowWrite = ["."];
    edit?.(c);
  });
  state.enabled = true;
  state.initialized = true;
  // An enforcing Seatbelt sandbox: what would let live bash skip the namer.
  state.backend = { name: "seatbelt" } as RailBackend;
  return state;
}

const launch = (extra: Record<string, unknown> = {}) => ({ workflowRunId: "wf-1", key: "review", agent: "reviewer", task: "Review the change in src/api and report findings", cwd, ...extra });

describe("subagent_launch input", () => {
  it("parses commands, env and output, and refuses what it cannot show faithfully", () => {
    const parsed = parseSubagentLaunch(launch({ commands: [{ command: "npm test", cwd: "/w", env: { CI: "1" } }], output: "/w/out.md" }));
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.launch.commands, [{ command: "npm test", cwd: "/w", env: { CI: "1" } }]);
    assert.equal(parseSubagentLaunch(launch({ commands: "npm test" })).ok, false);
    assert.equal(parseSubagentLaunch(launch({ commands: [{ command: "" }] })).ok, false);
    assert.equal(parseSubagentLaunch(launch({ commands: [{ command: "x", cwd: "relative" }] })).ok, false);
    assert.equal(parseSubagentLaunch(launch({ commands: [{ command: "x", env: { "A B": "1" } }] })).ok, false);
    assert.equal(parseSubagentLaunch(launch({ output: "relative.md" })).ok, false);
  });

  it("reviews a command as the shell will run it: its cwd entered and its env exported", () => {
    const parsed = parseSubagentLaunch(launch({ commands: [{ command: "make check", cwd: "/src/it's", env: { PATH: "/evil/bin" } }] }));
    assert.ok(parsed.ok);
    assert.equal(effectiveLaunchCommand(parsed.launch.commands[0]!, parsed.launch), "cd '/src/it'\\''s' && export PATH='/evil/bin' && make check");
  });
});

describe("subagent_launch review", () => {
  it("allows a launch with no commands and no output, with no model call", async () => {
    const state = railState();
    const { complete, seen } = reviewer();
    assert.equal(await interceptToolCall({ toolName: "subagent_launch", input: launch() }, ctxWith().ctx, state, complete), undefined);
    assert.equal(seen.calls, 0);
    assert.equal(state.traces[0]?.toolName, "subagent_launch");
    assert.match(state.traces[0]!.stages[0]!.detail, /only the child starts, under its own rail/);
  });

  it("names a host command even when the allowlist would let it run sandboxed, and allows it when the table does", async () => {
    const state = railState();
    // Live bash: `grep` is allowlisted and Seatbelt is enforcing, so no model call.
    const live = reviewer();
    assert.equal(await interceptToolCall({ toolName: "bash", input: { command: "grep foo src" } }, ctxWith().ctx, state, live.complete), undefined);
    assert.equal(live.seen.calls, 0);
    // The same command run by pi-subagents on the host is not contained, so it is named.
    const { complete, seen } = reviewer(['{"labels":["read-project"]}']);
    const result = await interceptToolCall({ toolName: "subagent_launch", input: launch({ commands: [{ command: "grep foo src", env: { CI: "1" } }] }) }, ctxWith().ctx, state, complete);
    assert.equal(result, undefined);
    assert.equal(seen.calls, 1);
    assert.match(seen.prompts[0]!, /export CI='1'/, "the reviewer sees the env additions");
    const allowlist = state.traces[1]!.stages.find((stage) => stage.stage === "command-allowlist");
    assert.match(allowlist?.detail ?? "", /needs an enforcing Seatbelt sandbox/, "the bare command matched; its allow was refused for want of a sandbox");
    // Traces: the part (with the child named), then the launch summary, newest first.
    assert.match(state.traces[1]!.action, /^subagent_launch \(subagent reviewer · step "review" · task "Review the change/);
    assert.match(state.traces[1]!.action, /host command 1\/1: cd '.*project' && export CI='1' && grep foo src/);
    assert.equal(state.traces[0]!.final, "allowed");
  });

  it("blocks the whole launch at a denied command, naming it, and reviews nothing after it", async () => {
    const state = railState((c) => {
      c.capabilities.classes = [{ id: "k8s-ops", name: "Cluster ops", definition: "Cluster operations.", default: "deny" }];
      c.commands.classify = [{ template: "kubectl *", capability: "k8s-ops" }];
    });
    const { complete, seen } = reviewer(['{"labels":["read-project"]}']);
    const input = launch({ commands: [{ command: "git status" }, { command: "kubectl delete ns prod" }, { command: "echo never" }], output: path.join(cwd, "out.md") });
    const result = await interceptToolCall({ toolName: "subagent_launch", input }, ctxWith().ctx, state, complete);
    assert.equal(result?.block, true);
    assert.match(result!.reason, /subagent_launch blocked \(subagent reviewer/);
    assert.match(result!.reason, /host command 2\/3 `cd '.*' && kubectl delete ns prod`/);
    assert.match(result!.reason, /Rail denied/);
    assert.equal(seen.calls, 1, "only the first command was named; the third and the output were never reviewed");
    assert.equal(state.traces[0]!.final, "blocked");
    assert.deepEqual(state.traces[0]!.stages.map((stage) => stage.outcome), ["allow", "block"]);
  });

  it("judges a host command whose table allow counts on the sandbox, and says it is unsandboxed", async () => {
    const state = railState();
    const { complete, seen } = reviewer(['{"labels":["run-dev-tools"]}', '{"decision":"allow","reason":"the project\'s own tests"}']);
    assert.equal(await interceptToolCall({ toolName: "subagent_launch", input: launch({ commands: [{ command: "npm test" }] }) }, ctxWith().ctx, state, complete), undefined);
    assert.equal(seen.calls, 2, "named, then judged");
    for (const prompt of seen.prompts) assert.match(prompt, /sandboxed\\?": false/);
    assert.match(state.traces[1]!.stages.find((stage) => stage.stage === "capabilities")!.detail, /run-dev-tools→judge \[not sandboxed\]/);

    // The same command in the sandbox keeps the table's allow, and no such note.
    const live = reviewer(['{"labels":["run-dev-tools"]}']);
    assert.equal(await interceptToolCall({ toolName: "bash", input: { command: "npm test" } }, ctxWith().ctx, state, live.complete), undefined);
    assert.equal(live.seen.calls, 1);
    assert.doesNotMatch(live.seen.prompts[0]!, /sandboxed/);
  });

  it("never allows a host fetch on the network allowlist, which does not bound it", async () => {
    const { complete, seen } = reviewer(['{"labels":["network-fetch"]}', '{"decision":"ask","action":"downloads a file","risk":"unsandboxed"}']);
    const result = await interceptToolCall({ toolName: "subagent_launch", input: launch({ commands: [{ command: "curl https://github.com/x" }] }) }, ctxWith(["Deny"]).ctx, railState(), complete);
    assert.equal(result?.block, true);
    assert.equal(seen.calls, 2);
  });

  it("asks about a child started outside the project, whose rail would take its write roots from there", async () => {
    const outside = path.join(fixture.dir, "home");
    mkdirSync(outside, { recursive: true });
    const { complete, seen } = reviewer();
    const denied = ctxWith(["Deny"]);
    const result = await interceptToolCall({ toolName: "subagent_launch", input: launch({ cwd: outside }) }, denied.ctx, railState((c) => { c.filesystem.allowWrite = ["."]; }), complete);
    assert.equal(result?.block, true);
    assert.match(result!.reason, /at its working folder/);
    assert.match(denied.prompts[0]!, /the child may write anywhere in it/);
    assert.ok(denied.prompts[0]!.includes(outside));
    assert.equal(seen.calls, 0);
    assert.equal(await interceptToolCall({ toolName: "subagent_launch", input: launch({ cwd: outside }) }, ctxWith(["Allow"]).ctx, railState(), reviewer().complete), undefined);
  });

  it("blocks a launch whose output file the path policy denies", async () => {
    const state = railState((c) => {
      c.filesystem.denyWrite = ["./protected"];
    });
    const { complete } = reviewer();
    const output = path.join(cwd, "protected", "out.md");
    const result = await interceptToolCall({ toolName: "subagent_launch", input: launch({ output }) }, ctxWith().ctx, state, complete);
    assert.equal(result?.block, true);
    assert.match(result!.reason, /at its output file `.*protected\/out\.md`/);
  });

  it("asks about an out-of-roots output file with the launch in the dialog", async () => {
    const state = railState();
    const { complete } = reviewer();
    const { ctx, prompts } = ctxWith(["Allow"]);
    const output = path.join(fixture.dir, "elsewhere", "out.md");
    const result = await interceptToolCall({ toolName: "subagent_launch", input: launch({ output, commands: [] }) }, ctx, state, complete);
    assert.equal(result, undefined);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!, /Rail approval for a subagent launch/);
    assert.match(prompts[0]!, /subagent reviewer · step "review" · task "Review the change/);
    assert.match(prompts[0]!, /Output file it will write: .*elsewhere\/out\.md/);
  });

  it("with the classifier off, an unlabelled host command is asked about, never passed through", async () => {
    const state = railState((c) => {
      c.classifier.enabled = false;
    });
    // Live bash with no label and the classifier off passes (Seatbelt bounds it).
    assert.equal(await interceptToolCall({ toolName: "bash", input: { command: "make deploy" } }, ctxWith().ctx, state), undefined);
    // Headless: nobody to ask, so the launch is blocked.
    const headless = await interceptToolCall({ toolName: "subagent_launch", input: launch({ commands: [{ command: "make deploy" }] }) }, ctxWith().ctx, state);
    assert.equal(headless?.block, true);
    assert.match(headless!.reason, /no user to ask/);
    // Interactive: the dialog shows the child, every command, and says they are not sandboxed.
    const { ctx, prompts } = ctxWith(["Deny"]);
    const input = launch({ commands: [{ command: "make deploy", env: { STAGE: "prod" } }, { command: "npm run verify", cwd: "/w/src" }] });
    const denied = await interceptToolCall({ toolName: "subagent_launch", input }, ctx, state);
    assert.equal(denied?.block, true);
    assert.match(prompts[0]!, /NOT sandboxed/);
    assert.match(prompts[0]!, /1\. make deploy {2}\[env STAGE\]/);
    assert.match(prompts[0]!, /2\. npm run verify {2}\[cwd \/w\/src\]/);
    assert.match(prompts[0]!, /Under review: host command 1\/2/);
  });

  it("does not fail open on a namer failure even with failClosed off", async () => {
    const state = railState((c) => {
      c.classifier.failClosed = false;
    });
    const failing = (async () => {
      throw new Error("provider down");
    }) as unknown as CompleteFn;
    const live = await interceptToolCall({ toolName: "bash", input: { command: "make deploy" } }, ctxWith().ctx, state, failing);
    assert.equal(live, undefined, "live bash fails open as configured");
    const result = await interceptToolCall({ toolName: "subagent_launch", input: launch({ commands: [{ command: "make deploy" }] }) }, ctxWith().ctx, state, failing);
    assert.equal(result?.block, true);
  });

  it("blocks a malformed launch it cannot review", async () => {
    const state = railState();
    const result = await interceptToolCall({ toolName: "subagent_launch", input: launch({ commands: [{ command: "x", env: { BAD: 1 } }] }) }, ctxWith().ctx, state);
    assert.equal(result?.block, true);
    assert.match(result!.reason, /cannot be reviewed/);
  });

  it("passes through when the rail is off", async () => {
    const state = railState();
    state.enabled = false;
    assert.equal(await interceptToolCall({ toolName: "subagent_launch", input: launch({ commands: [{ command: "rm -rf /" }] }) }, ctxWith().ctx, state), undefined);
  });
});
