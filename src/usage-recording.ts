// The rail's own model calls in pi's session cost. The namer, judge,
// configurator and eval run on the user's account but outside the session's
// messages, so without this the footer and /session would never count them.
// Each completion site (completeTextOnce and the classify call in
// classifier.ts, the grant agent's loop) hands its raw usage to a recorder
// built here, and the recorder writes one pi usage entry per completed call.
import type { Usage } from "@earendil-works/pi-ai";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";

/** pi's usage-entry `kind` for everything the rail spends; the seat goes in `note`. */
export const RAIL_USAGE_KIND = "pi-rail";

/** Records one completed call's usage. Never throws. */
export type UsageRecorder = (model: { provider: string; id: string }, usage: unknown) => void;

/** Where entries go: RuntimeState.appendUsage, wired to pi.appendUsage by index.ts. */
export interface UsageSink {
  appendUsage?: (record: UsageRecord) => void;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * pi's totals read every token field and `cost.total` unguarded, so a usage
 * with a missing field would poison the footer with NaN. Providers report the
 * full shape; this keeps a partial one (a test fake, an odd adapter) from
 * reaching the session. Undefined when the call reported nothing worth an
 * entry: no tokens and no cost.
 */
export function normalizeUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const usage = raw as Record<string, unknown>;
  const cost = usage.cost && typeof usage.cost === "object" ? (usage.cost as Record<string, unknown>) : {};
  const input = count(usage.input);
  const output = count(usage.output);
  const cacheRead = count(usage.cacheRead);
  const cacheWrite = count(usage.cacheWrite);
  const total = count(cost.total);
  if (input + output + cacheRead + cacheWrite === 0 && total === 0) return undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: count(usage.totalTokens) || input + output + cacheRead + cacheWrite,
    cost: {
      input: count(cost.input),
      output: count(cost.output),
      cacheRead: count(cost.cacheRead),
      cacheWrite: count(cost.cacheWrite),
      total,
      ...(cost.totalFromProvider === true ? { totalFromProvider: true } : {}),
    },
  };
}

/**
 * A recorder for one seat, or undefined when nothing is wired (tests, and any
 * context without a session). Recording is bookkeeping: a failure here — no
 * session yet, a stale extension context after a reload — is swallowed, so it
 * can never turn into a review failure. In a headless subagent child the entry
 * lands in the child's own session, which is where that child's spend belongs;
 * the parent never records the child's calls, so nothing is counted twice.
 */
export function railUsageRecorder(sink: UsageSink, note: string): UsageRecorder | undefined {
  const append = sink.appendUsage;
  if (!append) return undefined;
  return (model, raw) => {
    try {
      const usage = normalizeUsage(raw);
      if (!usage) return;
      append({ kind: RAIL_USAGE_KIND, provider: model.provider, model: model.id, usage, note });
    } catch {
      // Cost display only; the decision this call served must not notice.
    }
  };
}

/** Calls an optional recorder, guarding against one that throws after all. */
export function recordUsage(recorder: UsageRecorder | undefined, model: { provider: string; id: string }, usage: unknown): void {
  if (!recorder) return;
  try {
    recorder(model, usage);
  } catch {
    // See railUsageRecorder: never let accounting reach a decision.
  }
}
