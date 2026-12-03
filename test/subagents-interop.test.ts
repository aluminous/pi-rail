import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createRuntimeState, type RuntimeState } from "../src/state.ts";
import {
  acknowledgeRailInSubagentChild,
  findUnacknowledgedSubagents,
  railExtensionPath,
  RAIL_ACK_ID,
  registerRailAsRequiredChildExtension,
  REQUIRED_CHILD_EXTENSIONS_KEY,
  SUBAGENT_ACK_EVENT,
  SUBAGENT_ASYNC_COMPLETE_EVENT,
  waitCompletionRunIds,
  warnUnacknowledgedSubagents,
  watchSubagentCompletions,
} from "../src/subagents-interop.ts";
import { makeFixtureDir, testConfig } from "./helpers.ts";

function fakePi(): ExtensionAPI & { emitted: Array<{ channel: string; data: unknown }>; handlers: Map<string, (data: unknown) => void> } {
  const emitted: Array<{ channel: string; data: unknown }> = [];
  const handlers = new Map<string, (data: unknown) => void>();
  const pi = {
    emitted,
    handlers,
    events: {
      emit(channel: string, data: unknown) {
        emitted.push({ channel, data });
      },
      on: (channel: string, handler: (data: unknown) => void) => {
        handlers.set(channel, handler);
        return () => handlers.delete(channel);
      },
    },
  };
  return pi as unknown as ExtensionAPI & { emitted: typeof emitted; handlers: typeof handlers };
}

function enforcingState(): RuntimeState {
  const state = createRuntimeState();
  state.config = testConfig();
  state.enabled = true;
  state.initialized = true;
  return state;
}

function fakeCtx() {
  const notifications: Array<{ message: string; type?: string }> = [];
  return { notifications, ui: { notify: (message: string, type?: "info" | "warning" | "error") => notifications.push({ message, type }) } };
}

const LAUNCHED = { version: 1, source: "launch-resolved", disableAmbientExtensions: true, runtime: [], configured: [], required: ["pi-rail"], effective: [], omitted: {} };
const acked = (...ids: string[]) => ({ version: 1, source: "child-runtime", ids, omitted: 0 });

describe("acknowledgeRailInSubagentChild", () => {
  it("emits whenever the rail is enforcing: a foreground child has no env marker to gate on", () => {
    const pi = fakePi();
    assert.equal(acknowledgeRailInSubagentChild(pi, enforcingState()), true);
    assert.deepEqual(pi.emitted, [{ channel: SUBAGENT_ACK_EVENT, data: { id: RAIL_ACK_ID } }]);
  });

  it("does not emit when the rail is disabled or uninitialized", () => {
    const disabled = enforcingState();
    disabled.enabled = false;
    const uninitialized = enforcingState();
    uninitialized.initialized = false;
    const pi = fakePi();
    assert.equal(acknowledgeRailInSubagentChild(pi, disabled), false);
    assert.equal(acknowledgeRailInSubagentChild(pi, uninitialized), false);
    assert.equal(pi.emitted.length, 0);
  });

  it("swallows event bus failures", () => {
    const pi = { events: { emit: () => { throw new Error("no bus"); } } } as unknown as ExtensionAPI;
    assert.equal(acknowledgeRailInSubagentChild(pi, enforcingState()), false);
  });
});

describe("registerRailAsRequiredChildExtension", () => {
  it("writes a frozen, canonical pi-subagents v1 registry entry and disposes only its own", () => {
    const root: Record<symbol, unknown> = {};
    const registration = registerRailAsRequiredChildExtension({ sessionId: "s1", requireForAllRunners: false, root });
    assert.equal(registration.ok, true);
    const store = root[REQUIRED_CHILD_EXTENSIONS_KEY] as { version: number; bySession: Map<string, ReadonlyArray<Record<string, unknown>>> };
    assert.equal(store.version, 1);
    const snapshot = store.bySession.get("s1")!;
    assert.deepEqual(snapshot, [{ id: "pi-rail", path: fs.realpathSync(railExtensionPath()) }]);
    assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot[0]));
    assert.ok(fs.statSync(snapshot[0]!.path as string).isFile(), "the rail's index.ts is what children load");
    if (registration.ok) registration.dispose();
    assert.equal(store.bySession.has("s1"), false);
  });

  it("stamps requireForAllRunners when configured", () => {
    const root: Record<symbol, unknown> = {};
    registerRailAsRequiredChildExtension({ sessionId: "s1", requireForAllRunners: true, root });
    const store = root[REQUIRED_CHILD_EXTENSIONS_KEY] as { bySession: Map<string, ReadonlyArray<Record<string, unknown>>> };
    assert.equal(store.bySession.get("s1")![0]!.requireForAllRunners, true);
  });

  it("joins a registry pi-subagents created, and leaves another owner's registration alone", () => {
    const theirs = Object.freeze([Object.freeze({ id: "other", path: "/x.ts" })]);
    const root: Record<symbol, unknown> = { [REQUIRED_CHILD_EXTENSIONS_KEY]: { version: 1, bySession: new Map([["taken", theirs]]) } };
    const conflict = registerRailAsRequiredChildExtension({ sessionId: "taken", requireForAllRunners: false, root });
    assert.equal(conflict.ok, false);
    const store = root[REQUIRED_CHILD_EXTENSIONS_KEY] as { bySession: Map<string, unknown> };
    assert.equal(store.bySession.get("taken"), theirs);
    assert.equal(registerRailAsRequiredChildExtension({ sessionId: "free", requireForAllRunners: false, root }).ok, true);
  });

  it("refuses an unsupported registry version, a bad session id, and a missing entry module", () => {
    const newer = { [REQUIRED_CHILD_EXTENSIONS_KEY]: { version: 2, bySession: new Map() } };
    assert.equal(registerRailAsRequiredChildExtension({ sessionId: "s", requireForAllRunners: false, root: newer }).ok, false);
    assert.equal(registerRailAsRequiredChildExtension({ sessionId: " s", requireForAllRunners: false, root: {} }).ok, false);
    assert.equal(registerRailAsRequiredChildExtension({ sessionId: "", requireForAllRunners: false, root: {} }).ok, false);
    assert.equal(registerRailAsRequiredChildExtension({ sessionId: "s", extensionPath: "/nonexistent/index.ts", requireForAllRunners: false, root: {} }).ok, false);
  });

  it("a stale dispose (after a re-registration) does not remove the newer entry", () => {
    const root: Record<symbol, unknown> = {};
    const first = registerRailAsRequiredChildExtension({ sessionId: "s", requireForAllRunners: false, root });
    if (first.ok) first.dispose();
    const second = registerRailAsRequiredChildExtension({ sessionId: "s", requireForAllRunners: false, root });
    if (first.ok) first.dispose();
    const store = root[REQUIRED_CHILD_EXTENSIONS_KEY] as { bySession: Map<string, unknown> };
    assert.equal(store.bySession.has("s"), true);
    if (second.ok) second.dispose();
  });
});

describe("findUnacknowledgedSubagents (pi-subagents 0.90 result shapes)", () => {
  // A foreground single launch: compactForegroundDetails({ mode: "single", runId, results: [SingleResult] }).
  const foreground = (entry: Record<string, unknown>) => ({ mode: "single", runId: "run-1", results: [{ agent: "worker", index: 0, exitCode: 0, sessionFile: "/s/child.jsonl", launchResolvedExtensions: LAUNCHED, ...entry }] });

  it("ignores malformed details", () => {
    assert.deepEqual(findUnacknowledgedSubagents(undefined), []);
    assert.deepEqual(findUnacknowledgedSubagents("text"), []);
    assert.deepEqual(findUnacknowledgedSubagents({ results: "nope" }), []);
    assert.deepEqual(findUnacknowledgedSubagents({ results: [null, 4, "x"] }), []);
  });

  it("accepts plain and versioned acknowledgement ids", () => {
    for (const id of [RAIL_ACK_ID, `${RAIL_ACK_ID}@0.2.0`]) {
      assert.deepEqual(findUnacknowledgedSubagents(foreground({ runtimeAcknowledgedExtensions: acked("other-ext", id) })), []);
    }
  });

  it("reports a finished foreground child that carries launch evidence but no rail acknowledgement", () => {
    assert.deepEqual(findUnacknowledgedSubagents(foreground({ runtimeAcknowledgedExtensions: acked("other-ext") })), [
      { agent: "worker", key: "/s/child.jsonl", externalRunner: undefined },
    ]);
    // No acknowledgement at all is reported as an absent field, never ids: [].
    assert.equal(findUnacknowledgedSubagents(foreground({})).length, 1);
  });

  it("names external runners, which carry no launch evidence but cannot load the rail", () => {
    const details = { mode: "single", runId: "run-2", results: [{ agent: "codex", exitCode: 0, runner: { type: "external-cli" } }] };
    assert.deepEqual(findUnacknowledgedSubagents(details), [{ agent: "codex", key: "run:run-2#0", externalRunner: "external-cli" }]);
  });

  it("says nothing about entries from channels that drop extension data (a workflow's awaited background children)", () => {
    const workflow = { mode: "workflow", runId: "wf", results: [{ agent: "scout", exitCode: 0, workflowKey: "scan", runId: "child-1" }] };
    assert.deepEqual(findUnacknowledgedSubagents(workflow), []);
  });

  it("skips detached, running and unsettled entries, and background launch records", () => {
    assert.deepEqual(findUnacknowledgedSubagents(foreground({ detached: true })), []);
    assert.deepEqual(findUnacknowledgedSubagents(foreground({ exitCode: undefined, progress: { status: "running" } })), []);
    assert.deepEqual(findUnacknowledgedSubagents(foreground({ exitCode: undefined })), []);
    const started = { mode: "single", runId: "bg-1", asyncId: "bg-1", asyncDir: "/tmp/runs/bg-1", results: [], launchResolvedExtensions: LAUNCHED };
    assert.deepEqual(findUnacknowledgedSubagents(started), []);
  });

  it("reads a subagent:async-complete payload (the runner's result file)", () => {
    const payload = { id: "bg-1", runId: "bg-1", state: "complete", results: [{ agent: "worker", success: true, sessionFile: "/s/bg.jsonl", launchResolvedExtensions: LAUNCHED }] };
    assert.deepEqual(findUnacknowledgedSubagents(payload), [{ agent: "worker", key: "/s/bg.jsonl", externalRunner: undefined }]);
  });

  it("recognises the wait tool by shape, whatever it is named", () => {
    assert.deepEqual(waitCompletionRunIds({ mode: "management", results: [], completions: [{ runId: "bg-1", agent: "worker" }, { agent: "x" }] }), ["bg-1"]);
    assert.deepEqual(waitCompletionRunIds({ mode: "management", results: [], wait: { reason: "window_elapsed" } }), []);
    assert.deepEqual(waitCompletionRunIds({ mode: "single", completions: [{ runId: "x" }] }), []);
  });
});

describe("warnUnacknowledgedSubagents", () => {
  const eventFor = (results: unknown[]) => ({ toolName: "subagent", details: { mode: "single", runId: "r", results } });

  it("warns once per child and dedupes on repeated results", () => {
    const ctx = fakeCtx();
    const state = enforcingState();
    const event = eventFor([{ agent: "worker", exitCode: 0, sessionFile: "/tmp/a.jsonl", launchResolvedExtensions: LAUNCHED }]);
    warnUnacknowledgedSubagents(event, ctx, state);
    warnUnacknowledgedSubagents(event, ctx, state);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0]?.type, "warning");
    assert.match(ctx.notifications[0]?.message ?? "", /worker/);
    assert.match(ctx.notifications[0]?.message ?? "", /ran without the rail/);
  });

  it("tells the user how to refuse external runners", () => {
    const ctx = fakeCtx();
    warnUnacknowledgedSubagents(eventFor([{ agent: "codex", exitCode: 0, runner: { type: "external-cli" } }]), ctx, enforcingState());
    assert.match(ctx.notifications[0]?.message ?? "", /requireForAllRunners/);
  });

  it("stays quiet when the rail is disabled or children acknowledged", () => {
    const ctx = fakeCtx();
    const disabled = enforcingState();
    disabled.enabled = false;
    warnUnacknowledgedSubagents(eventFor([{ agent: "worker", exitCode: 0, launchResolvedExtensions: LAUNCHED }]), ctx, disabled);
    warnUnacknowledgedSubagents(eventFor([{ agent: "worker", exitCode: 0, launchResolvedExtensions: LAUNCHED, runtimeAcknowledgedExtensions: acked(RAIL_ACK_ID) }]), ctx, enforcingState());
    assert.equal(ctx.notifications.length, 0);
  });

  it("checks a wait result's completed background runs against their status.json", async () => {
    const fixture = makeFixtureDir();
    try {
      const asyncDir = path.join(fixture.dir, "bg-1");
      fs.mkdirSync(asyncDir);
      fs.writeFileSync(
        path.join(asyncDir, "status.json"),
        JSON.stringify({ state: "complete", steps: [{ agent: "worker", status: "complete", sessionFile: "/s/bg.jsonl", launchResolvedExtensions: LAUNCHED }] }),
      );
      const ctx = fakeCtx();
      const state = enforcingState();
      warnUnacknowledgedSubagents({ toolName: "subagent", details: { mode: "single", runId: "bg-1", asyncDir, results: [] } }, ctx, state);
      assert.equal(state.subagentRunDirs.get("bg-1"), asyncDir);
      warnUnacknowledgedSubagents({ toolName: "my_wait", details: { mode: "management", results: [], completions: [{ runId: "bg-1" }] } }, ctx, state);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(ctx.notifications.length, 1);
      assert.match(ctx.notifications[0]?.message ?? "", /worker/);
    } finally {
      fixture.cleanup();
    }
  });

  it("warns from the parent bus when a background run completes", () => {
    const pi = fakePi();
    const state = enforcingState();
    const ctx = fakeCtx();
    state.lastUiContext = ctx as unknown as RuntimeState["lastUiContext"];
    watchSubagentCompletions(pi, state);
    pi.handlers.get(SUBAGENT_ASYNC_COMPLETE_EVENT)!({ runId: "bg-2", results: [{ agent: "worker", success: true, sessionFile: "/s/b2.jsonl", launchResolvedExtensions: LAUNCHED }] });
    pi.handlers.get(SUBAGENT_ASYNC_COMPLETE_EVENT)!({ runId: "bg-3", results: [{ agent: "ok", success: true, launchResolvedExtensions: LAUNCHED, runtimeAcknowledgedExtensions: acked(RAIL_ACK_ID) }] });
    assert.equal(ctx.notifications.length, 1);
    assert.match(ctx.notifications[0]?.message ?? "", /worker/);
  });
});
