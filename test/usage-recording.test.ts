// The rail's own model usage in pi's session cost: the recorder that turns a
// completed call into a pi.appendUsage entry, and the completion choke point
// (completeTextOnce) that feeds it once per billed attempt — failed ones too —
// without ever letting a recording failure reach a review.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai/compat";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import { runJudging, runNaming, type ClassifierIO, type CompleteFn } from "../src/classifier.ts";
import { normalizeUsage, RAIL_USAGE_KIND, railUsageRecorder, recordUsage } from "../src/usage-recording.ts";
import { testConfig } from "./helpers.ts";

const model = { provider: "test", id: "fake-model" } as Model<Api>;
const USAGE = { input: 100, output: 7, cacheRead: 900, cacheWrite: 0, totalTokens: 1007, cost: { input: 0.0001, output: 0.00002, cacheRead: 0.00009, cacheWrite: 0, total: 0.00021 } };

function io(replies: string[], recordUsageFn: ClassifierIO["recordUsage"]): ClassifierIO {
  const complete = (async () => ({
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: replies.shift() ?? "" }],
    usage: { ...USAGE },
    timestamp: Date.now(),
  })) as unknown as CompleteFn;
  return {
    cwd: "/repo",
    signal: undefined,
    complete,
    getAuth: async () => ({ ok: true, apiKey: "test-key" }),
    recordUsage: recordUsageFn,
    notify: () => {},
    recentUserMessages: () => [],
    sleep: async () => {},
  };
}

describe("normalizeUsage", () => {
  it("passes a full usage through", () => {
    assert.deepEqual(normalizeUsage(USAGE), USAGE);
  });

  it("fills what a partial usage lacks, so pi's totals never read undefined", () => {
    assert.deepEqual(normalizeUsage({ input: 10, output: 5 }), {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
  });

  it("keeps a provider-billed flag", () => {
    assert.equal(normalizeUsage({ ...USAGE, cost: { ...USAGE.cost, totalFromProvider: true } })?.cost.totalFromProvider, true);
  });

  it("drops a call that reported nothing worth an entry", () => {
    assert.equal(normalizeUsage(undefined), undefined);
    assert.equal(normalizeUsage({ input: 0, output: 0 }), undefined);
    assert.equal(normalizeUsage({ input: Number.NaN, output: -3 }), undefined);
  });
});

describe("railUsageRecorder", () => {
  it("is absent without a sink (tests, no session)", () => {
    assert.equal(railUsageRecorder({}, "namer"), undefined);
  });

  it("writes one pi usage entry per call, tagged with the rail kind and the seat", () => {
    const entries: UsageRecord[] = [];
    const record = railUsageRecorder({ appendUsage: (entry) => entries.push(entry) }, "judge")!;
    record({ provider: "anthropic", id: "claude-x" }, USAGE);
    record({ provider: "anthropic", id: "claude-x" }, { input: 0, output: 0 });
    assert.deepEqual(entries, [{ kind: RAIL_USAGE_KIND, provider: "anthropic", model: "claude-x", usage: USAGE, note: "judge" }]);
  });

  it("swallows a sink that throws (a stale context after reload, no session yet)", () => {
    const record = railUsageRecorder({ appendUsage: () => { throw new Error("extension context is no longer active"); } }, "namer")!;
    assert.doesNotThrow(() => record(model, USAGE));
    assert.doesNotThrow(() => recordUsage(() => { throw new Error("boom"); }, model, USAGE));
    assert.doesNotThrow(() => recordUsage(undefined, model, USAGE));
  });
});

describe("usage at the completion choke point", () => {
  it("records every billed namer attempt, including one whose reply failed to parse", async () => {
    const seen: unknown[] = [];
    const named = await runNaming({
      io: io(["not json", '{"labels":["read-project"]}'], (_model, usage) => seen.push(usage)),
      model,
      config: testConfig(),
      toolName: "read",
      input: { path: "README.md" },
    });
    assert.deepEqual(named.labels, ["read-project"]);
    assert.equal(named.attempts, 2);
    assert.deepEqual(seen, [USAGE, USAGE]);
  });

  it("records the judge's calls the same way", async () => {
    const entries: UsageRecord[] = [];
    await runJudging({
      io: io(['{"decision":"allow","reason":"routine"}'], railUsageRecorder({ appendUsage: (entry) => entries.push(entry) }, "judge")),
      model,
      config: testConfig(),
      toolName: "bash",
      input: { command: "git status" },
      labels: ["read-project"],
    });
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.note, "judge");
    assert.equal(entries[0]!.model, "fake-model");
  });

  it("a recorder that throws cannot change the review", async () => {
    const named = await runNaming({
      io: io(['{"labels":["read-project"]}'], () => {
        throw new Error("appendUsage exploded");
      }),
      model,
      config: testConfig(),
      toolName: "read",
      input: { path: "README.md" },
    });
    assert.deepEqual(named.labels, ["read-project"]);
    assert.equal(named.attempts, 1);
  });
});
