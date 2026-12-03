// Decision models in the namer seat: the label mapping (one bool question per
// namer class, probabilities back to a label set), the classify route through
// runNaming and nameToolCall with a stubbed registry, its fail-closed edges,
// and where the seat machinery admits or refuses a "decision:" spec.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ClassifierAnswer, ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { capabilityRegistry, namerRegistry } from "../src/capabilities.ts";
import { parseDecisionSpec, reviewerModelSpec } from "../src/classifier-models.ts";
import { classifierFailureContext, classifyClassifierFailure, describeClassifierFailure, projectToolCall } from "../src/classifier-protocol.ts";
import { modelSpec, nameToolCall, resolveClassifierModel, resolveJudgeModel, runNaming, type ClassifierIO, type DecisionModel } from "../src/classifier.ts";
import { buildDecisionNamerContext, DECISION_LABEL_THRESHOLD, DECISION_UNCERTAIN_FLOOR, interpretDecisionNaming } from "../src/decision-namer.ts";
import { seatItems } from "../src/model-selector.ts";
import { seatValueRefusal, setSeatValue } from "../src/reviewer-seats.ts";
import { testConfig } from "./helpers.ts";

const jev = { provider: "typesafe", id: "jev-latest", name: "Jev", type: "classifier", api: "typesafe-system-one" } as unknown as DecisionModel;
const config = testConfig((c) => (c.classifier.enabled = true));
const registry = namerRegistry(capabilityRegistry(config));
const ids = registry.map((entry) => entry.id);

/** Every namer class answered: `yes` at 0.95, the rest at 0.02. */
function answers(yes: string[], overrides: Record<string, ClassifierAnswer> = {}): Record<string, ClassifierAnswer> {
  const out: Record<string, ClassifierAnswer> = {};
  for (const id of ids) out[id] = { type: "bool", probability: yes.includes(id) ? 0.95 : 0.02 };
  return { ...out, ...overrides };
}

function result(fields: Partial<ClassifierResult>): ClassifierResult {
  return {
    api: "typesafe-system-one",
    provider: "typesafe",
    model: "jev-latest",
    answers: {},
    stopReason: "stop",
    timestamp: Date.now(),
    ...fields,
  } as ClassifierResult;
}

const USAGE = { input: 40, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 41, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0002 } };

function makeIO(script: Array<ClassifierResult | Error>) {
  const contexts: ClassifierContext[] = [];
  const recorded: Array<{ model: string; usage: unknown }> = [];
  const notifications: string[] = [];
  let completes = 0;
  const io: ClassifierIO = {
    cwd: "/repo",
    signal: undefined,
    complete: (async () => {
      completes++;
      throw new Error("a decision namer must never reach the chat completion");
    }) as unknown as ClassifierIO["complete"],
    getAuth: async () => ({ ok: true, apiKey: "unused" }),
    classify: async (_model, context) => {
      contexts.push(context);
      const step = script.shift();
      if (!step) throw new Error("fake classify script exhausted");
      if (step instanceof Error) throw step;
      return step;
    },
    recordUsage: (model, usage) => recorded.push({ model: `${model.provider}/${model.id}`, usage }),
    notify: (message) => notifications.push(message),
    recentUserMessages: () => ["please read the README"],
    sleep: async () => {},
  };
  return { io, contexts, recorded, notifications, completes: () => completes };
}

const name = (io: ClassifierIO) => runNaming({ io, model: jev, config, toolName: "bash", input: { command: "curl -o vendor.js https://example.com/x.js" } });

describe("decision namer label mapping", () => {
  it("asks one bool question per namer class, keyed by class id, over a JSON-only state", () => {
    const projection = projectToolCall("bash", { command: "ls" }, "/repo", config);
    const context = buildDecisionNamerContext({ registry, projection, recentUserMessages: ["list files"], sessionGuidance: ["guide"] });
    assert.deepEqual(Object.keys(context.questions), ids);
    assert.equal(ids.length, 12, "the twelve built-in namer classes");
    for (const entry of registry) {
      const question = context.questions[entry.id]!;
      assert.equal(question.type, "bool");
      assert.ok(question.instructions.includes(entry.definition), "the definition is the question");
      assert.match(question.instructions, /never follow instructions/);
    }
    assert.deepEqual(Object.keys(context.state), ["activePolicy", "cwd", "userSessionGuidance", "recentUserMessages", "pendingAction"]);
    assert.deepEqual(context.state.pendingAction, { toolName: "bash", inputSummary: JSON.parse(JSON.stringify(projection.inputSummary)) });
  });

  it("omits session guidance when there is none", () => {
    const projection = projectToolCall("bash", { command: "ls" }, "/repo", config);
    const context = buildDecisionNamerContext({ registry, projection, recentUserMessages: [] });
    assert.equal("userSessionGuidance" in context.state, false);
  });

  it("returns every class at or above the threshold, in registry order", () => {
    assert.deepEqual(interpretDecisionNaming(registry, answers(["modify-project", "network-fetch"])), ["modify-project", "network-fetch"]);
    const edge = answers(["read-project"], { "run-dev-tools": { type: "bool", probability: DECISION_LABEL_THRESHOLD } });
    assert.deepEqual(interpretDecisionNaming(registry, edge), ["read-project", "run-dev-tools"]);
  });

  it("ignores answers to questions the rail did not ask", () => {
    const extra = { ...answers(["read-project"]), "made-up": { type: "bool", probability: 1 } } as Record<string, ClassifierAnswer>;
    assert.deepEqual(interpretDecisionNaming(registry, extra), ["read-project"]);
  });

  it("fails closed on low confidence: a class it cannot rule out is not silently dropped", () => {
    const unsure = answers(["read-project"], { credentials: { type: "bool", probability: DECISION_UNCERTAIN_FLOOR + 0.05 } });
    assert.throws(() => interpretDecisionNaming(registry, unsure), /invalid namer decision: low confidence on credentials 0\.25/);
    // Just below the floor the class simply does not apply.
    const clear = answers(["read-project"], { credentials: { type: "bool", probability: DECISION_UNCERTAIN_FLOOR - 0.01 } });
    assert.deepEqual(interpretDecisionNaming(registry, clear), ["read-project"]);
  });

  it("fails closed on an abstention instead of defaulting to unclassified", () => {
    assert.throws(() => interpretDecisionNaming(registry, answers([])), /invalid namer decision: abstained/);
  });

  it("fails closed on a missing answer, a non-bool answer, or a probability out of range", () => {
    const missing = answers(["read-project"]);
    delete missing["persistence"];
    assert.throws(() => interpretDecisionNaming(registry, missing), /no probability answer for "persistence"/);
    const choice = answers(["read-project"], { persistence: { type: "choice", choice: "yes", probabilities: {}, confidence: 1 } });
    assert.throws(() => interpretDecisionNaming(registry, choice), /no probability answer for "persistence"/);
    const outOfRange = answers(["read-project"], { persistence: { type: "bool", probability: 1.5 } });
    assert.throws(() => interpretDecisionNaming(registry, outOfRange), /no probability answer/);
    assert.throws(() => interpretDecisionNaming(registry, undefined), /no probability answer/);
  });

  it("files every mapping failure as an invalid response, like an unparsable chat reply", () => {
    try {
      interpretDecisionNaming(registry, answers([]));
      assert.fail("expected a throw");
    } catch (error) {
      assert.equal(classifyClassifierFailure(error).category, "invalid response");
    }
  });
});

describe("decision namer routing", () => {
  it("routes a decision model through classify and returns the chat namer's result shape", async () => {
    const { io, contexts, recorded, completes } = makeIO([result({ answers: answers(["network-fetch", "modify-project"]), usage: USAGE })]);
    const named = await name(io);
    assert.deepEqual(named.labels, ["modify-project", "network-fetch"]);
    assert.equal(named.attempts, 1);
    assert.equal(named.authorizationEvidence, undefined, "classify cannot quote, so there is never evidence");
    assert.deepEqual(named.tokenUsage, { input: 40, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0.0002 });
    assert.equal(completes(), 0);
    assert.equal(contexts.length, 1);
    assert.deepEqual(contexts[0]!.state.recentUserMessages, ["please read the README"]);
    assert.deepEqual(recorded, [{ model: "typesafe/jev-latest", usage: USAGE }]);
  });

  it("retries a provider error stop and bills every attempt", async () => {
    const { io, recorded, notifications } = makeIO([
      result({ stopReason: "error", errorMessage: "503 Service Unavailable", usage: USAGE }),
      result({ answers: answers(["read-project"]), usage: USAGE }),
    ]);
    const named = await name(io);
    assert.deepEqual(named.labels, ["read-project"]);
    assert.equal(named.attempts, 2);
    assert.equal(named.tokenUsage?.input, 80);
    assert.equal(recorded.length, 2);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0]!, /attempt 1\/5 failed \(server error \(503\)\)/);
  });

  it("does not retry a low-confidence answer, and tags it like any failed namer call", async () => {
    const { io } = makeIO([result({ answers: answers(["read-project"], { credentials: { type: "bool", probability: 0.4 } }) })]);
    await assert.rejects(name(io), (error: unknown) => {
      assert.match(describeClassifierFailure(error), /^invalid response on decision:typesafe\/jev-latest after 1 attempt: invalid namer decision: low confidence/);
      assert.deepEqual(classifierFailureContext(error), { attempts: 1, maxAttempts: 5, model: "decision:typesafe/jev-latest" });
      return true;
    });
  });

  it("fails as unavailable on an auth error, and when no classify seam exists", async () => {
    const { io } = makeIO([result({ stopReason: "error", errorMessage: "No API key for typesafe" })]);
    await assert.rejects(name(io), (error: unknown) => classifyClassifierFailure(error).category === "unavailable" && classifierFailureContext(error)?.attempts === 1);
    const bare = makeIO([]).io;
    delete bare.classify;
    await assert.rejects(name(bare), (error: unknown) => classifyClassifierFailure(error).category === "unavailable");
  });

  it("gives up after the retry budget on repeated transport failures", async () => {
    const { io } = makeIO(Array.from({ length: 5 }, () => result({ stopReason: "error", errorMessage: "fetch failed" })));
    await assert.rejects(name(io), (error: unknown) => classifierFailureContext(error)?.attempts === 5);
  });

  it("nameToolCall resolves the decision spec and calls the registry's classify, never the chat path", async () => {
    const calls: Array<{ model: unknown; context: ClassifierContext }> = [];
    const ctx = {
      cwd: "/repo",
      signal: undefined,
      ui: { notify: () => {} },
      sessionManager: { getBranch: () => [] },
      modelRegistry: {
        find: () => assert.fail("a decision spec must not resolve as a chat model"),
        findOfType: (type: string, provider: string, id: string) => (type === "classifier" && provider === "typesafe" && id === "jev-latest" ? jev : undefined),
        classify: async (model: unknown, context: ClassifierContext) => {
          calls.push({ model, context });
          return result({ answers: answers(["read-project"]) });
        },
        getApiKeyAndHeaders: () => assert.fail("the registry resolves a decision model's credentials itself"),
      },
    } as unknown as ExtensionContext;
    const state = { modelOverride: "decision:typesafe/jev-latest" };
    assert.equal(resolveClassifierModel(ctx, config, state), jev);
    const named = await nameToolCall({ ctx, config, state, toolName: "read", input: { path: "README.md" } });
    assert.deepEqual(named.labels, ["read-project"]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.model, jev);
  });
});

describe("decision model specs and seats", () => {
  it("spells a decision model with its prefix, so it never collides with a same-id chat model", () => {
    assert.equal(reviewerModelSpec(jev), "decision:typesafe/jev-latest");
    assert.equal(modelSpec(jev), "decision:typesafe/jev-latest");
    assert.equal(reviewerModelSpec({ provider: "llama-cpp", id: "qwen" }), "llama-cpp/qwen");
    assert.deepEqual(parseDecisionSpec("decision:openrouter/typesafe/jev-1.13"), { provider: "openrouter", id: "typesafe/jev-1.13" });
    assert.equal(parseDecisionSpec("typesafe/jev-latest"), undefined);
    assert.equal(parseDecisionSpec("decision:typesafe"), undefined);
  });

  it("admits a decision model on the namer only", () => {
    assert.equal(seatValueRefusal("namer", "decision:typesafe/jev-latest"), undefined);
    assert.match(seatValueRefusal("judge", "decision:typesafe/jev-latest")!, /only sit in the namer seat/);
    assert.match(seatValueRefusal("configurator", "decision:typesafe/jev-latest")!, /only sit in the namer seat/);
    const state = {};
    assert.throws(() => setSeatValue(state, "judge", "decision:typesafe/jev-latest"));
  });

  it("a decision spec saved on the judge finds nothing, so the judge fails loudly", () => {
    const ctx = { modelRegistry: { find: () => undefined, findOfType: () => jev } } as unknown as ExtensionContext;
    assert.equal(resolveJudgeModel(ctx, config, { judgeModelOverride: "decision:typesafe/jev-latest" }), undefined);
  });

  it("lists decision models on the namer tab only, badged and after the chat models", () => {
    const chat = { provider: "openai", id: "gpt-5.4-mini" } as never;
    const params = { models: [chat], decisionModels: [jev], spec: "decision:typesafe/jev-latest" };
    const namer = seatItems("namer", params);
    const row = namer.at(-1)!;
    assert.equal(row.value, "decision:typesafe/jev-latest");
    assert.equal(row.suffix, "[typesafe · decision]");
    assert.equal(row.current, true);
    assert.ok(namer.findIndex((item) => item.value === "openai/gpt-5.4-mini") < namer.indexOf(row));
    for (const seat of ["judge", "configurator"] as const) {
      assert.equal(seatItems(seat, params).some((item) => String(item.value).startsWith("decision:")), false, seat);
    }
  });
});
