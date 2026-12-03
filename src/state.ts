import type { ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent";
import type { ApprovalMailbox } from "./approval-mailbox.ts";
import type { RailBackend } from "./backends/types.ts";
import {
  applyReadOnlyPreset,
  clearPreset,
  createCapabilityState,
  recordCapabilityDecided,
  recordCapabilityHits,
  type CapabilityId,
  type CapabilityState,
  type Disposition,
} from "./capabilities.ts";
import type { ClassifierTokenUsage, RailDecision, RailOutcome } from "./classifier-protocol.ts";
import type { ClassifierState } from "./classifier.ts";
import type { ResolvedRailConfig } from "./config.ts";
import { TRACE_LIMIT, type DecisionTrace } from "./decision-trace.ts";
import { baseConfigOf, createSessionLayer, invalidateSessionCache, withSessionLayer, type SessionLayer } from "./policy-store.ts";
import type { AccessKind } from "./policy.ts";
import type { CorpusWriter } from "./replay-corpus.ts";

export interface RailEvent {
  at: number;
  toolName: string;
  decision: RailOutcome | "block" | "error";
  /** Capability labels behind the decision, when it came from the table. */
  capabilities?: CapabilityId[];
  reason: string;
}

/**
 * Which rail model seat made a call: the cheap namer, the judge the table
 * escalates to, the grant configurator (`/rail grant <text>`), or `/rail eval`
 * — whose namer and judge calls are kept apart from the live seats' so the cost
 * tab never bills a model check to classification.
 */
export type ReviewerRole = "namer" | "judge" | "configurator" | "eval";

/**
 * Token, dollar, and latency accounting for one model in one reviewer role.
 * Namer and judge are kept apart even on the same model spec: "what does
 * classification cost" and "what does escalation cost" are different questions,
 * and a session where judge:current is the session's own strong model would
 * otherwise average the two together.
 */
export interface ModelUsageStats {
  /** provider/id, or "unknown" when the spec could not be resolved at call time. */
  model: string;
  role: ReviewerRole;
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Dollars, summed over the calls the provider actually priced. */
  costUsd: number;
  /** Calls whose usage carried no price, so a cost total can say how much of the session it covers. */
  unpricedCalls: number;
  totalLatencyMs: number;
  maxLatencyMs: number;
}

/** How many rows the recent-classification and recent-judgement views keep. */
export const REVIEW_RING_LIMIT = 20;

/** How many rows the recent-events view (the status page and the judge's context window) keeps. */
export const RECENT_EVENT_LIMIT = 8;

/** One resolved capability decision, as the namer tab lists them. */
export interface ClassificationRecord {
  at: number;
  toolName: string;
  /** The command or path the call was about (truncated); "" when the tool has neither. */
  target: string;
  labels: CapabilityId[];
  /** What the table resolved over those labels, before a judge or the user answered. */
  disposition: Disposition;
  decision: RailOutcome;
  /** The one-line reason the event view and the last-decision line show; the namer tab shows `target` instead. */
  reason: string;
  /** The whole review's latency — namer plus judge; 0 when the labels were entirely deterministic. */
  latencyMs: number;
  /** The whole review's tokens, judge included; the judge tab breaks out its own share. */
  inputTokens: number;
  outputTokens: number;
  /** Namer model; absent when the labels were deterministic (a `judge` disposition still means the judge ran). */
  model?: string;
}

/**
 * One entry on the session's decision spine — the single recency list every
 * "what just happened" surface derives from. A `review` entry is a resolved
 * capability decision and feeds three views at once (the event window, the
 * namer tab, the last-decision line); an `event` entry is everything else the
 * event window shows (blocks, path approvals, errors, forwarded asks); a
 * `judgement` entry is one escalation review for the judge tab. Judgements
 * stay separate from the review they belong to because live records them when
 * the judge returns while replay records them after the review folds — the
 * views filter by kind, so that interleaving difference can never show.
 */
export type DecisionEntry =
  | { kind: "event"; event: RailEvent }
  | { kind: "review"; review: ClassificationRecord }
  | { kind: "judgement"; judgement: JudgementRecord };

/** The last resolved capability decision, as /rail model and the status panel report it. */
export interface LastRailDecision {
  toolName: string;
  at: number;
  labels: CapabilityId[];
  decision: RailOutcome;
  reason: string;
}

/** One escalation review, as the judge tab lists them. */
export interface JudgementRecord {
  at: number;
  toolName: string;
  /** The command or path the call was about (truncated); "" when the tool has neither. */
  target: string;
  labels: CapabilityId[];
  verdict: RailDecision;
  reason: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  model?: string;
}

export interface RailStats {
  reviewed: number;
  allowed: number;
  denied: number;
  asked: number;
  /**
   * Asks the user answered with the stop key rather than with a decision. Kept
   * apart from `denied` and `blocked`: the user interrupted the agent, which
   * says nothing about whether they would have allowed the action.
   */
  stopped: number;
  blocked: number;
  errors: number;
  /** Classifier failures bucketed by cause ("timeout", "server error", "connection", …); only kinds actually seen appear. */
  errorsByKind: Record<string, number>;
  ruleHits: number;
  classifierHits: number;
  classifierDenials: number;
  /** Reads and allowlisted commands exempted from classifier review deterministically. */
  classifierSkips: number;
  classifierInputTokens: number;
  classifierOutputTokens: number;
  /** Input tokens served from the provider prompt cache (subset of total prompt tokens, not of classifierInputTokens). */
  classifierCacheReadTokens: number;
  classifierCacheWriteTokens: number;
  /** Per-model, per-role accounting, keyed "<role>:<model>"; only models actually called appear. */
  modelUsage: Record<string, ModelUsageStats>;
  turnRuleHits: number;
  turnClassifierHits: number;
  turnClassifierDenials: number;
  turnBlocked: number;
}

/** "status"/"policy"/"grants"/"model" are the toggleable live views; "grant" is the grant confirmation; "report" is one-shot output (smoke, critique). */
export type RailViewKind = "status" | "policy" | "grants" | "model" | "grant" | "report";

/**
 * An open live rail view — a TUI overlay popup or an RPC widget.
 * refresh() re-renders content from current state, close() dismisses it.
 */
export interface RailLiveView {
  kind: RailViewKind;
  refresh(): void;
  close(): void;
  /**
   * Tabbed panels only (the policy page): retarget the open panel instead of
   * closing it, so `/rail policy rules` with the dispositions tab up switches
   * tabs rather than toggling the whole panel away.
   */
  selectTab?(tab: string): void;
  activeTab?(): string;
}

export interface RuntimeState {
  /**
   * The effective policy: the config files folded (the base), with the
   * session layer on top. An accessor, not a field: every reader — the
   * interceptor's classify rules, the namer's registry, the status pages —
   * must see session ops on the very next read, and an accessor is the one
   * place that cannot be forgotten. Assigning sets the base; assigning a
   * derived value back maps it to its base so the session layer never stacks
   * twice. Recomputed only when the base or the session layer changes.
   */
  config: ResolvedRailConfig | undefined;
  /** The base alone: config files folded, no session layer. What a row "persists" as. */
  readonly baseConfig: ResolvedRailConfig | undefined;
  /**
   * Session-layer grants: named session grants plus the implicit
   * session-edits grant the policy page writes. Survives resume (persisted
   * as a session entry by src/session-policy.ts) and deliberately does not
   * rewind with /tree — it is a setting the user chose, not branch memory.
   */
  sessionPolicy: SessionLayer;
  /** Whether session-layer changes are written to the session file; false for ephemeral sessions and tests. */
  sessionPolicyPersistent: boolean;
  backend: RailBackend | undefined;
  enabled: boolean;
  disabledForNextAgent: boolean;
  /** Session read-only mode: write/edit blocked, bash named-and-judged under the read-only disposition preset (blocked if the classifier is off). */
  readOnly: boolean;
  initialized: boolean;
  lastError: string | undefined;
  warnings: string[];
  classifier: ClassifierState;
  /** The read-only preset and per-class stats. */
  capabilities: CapabilityState;
  /** Open live status/policy view (TUI overlay or RPC widget), if any. */
  liveView?: RailLiveView;
  approvals: {
    read: string[];
    write: string[];
  };
  stats: RailStats;
  /**
   * The decision spine, newest first. Not read directly by consumers — the
   * derived views below (recentEvents, recentClassifications, recentJudgements,
   * lastRailDecision) slice it per surface, each under its own cap; the list
   * itself keeps whatever the largest view still needs (see pushDecision).
   */
  decisions: DecisionEntry[];
  /** Per-call decision traces for /rail explain, newest first (last TRACE_LIMIT). */
  traces: DecisionTrace[];
  /** Most recent sandboxed bash execution, for the /rail why sandbox-denial window. */
  lastBashCommand?: { command: string; startedAt: number; endedAt?: number };
  /** provider/id specs with configured auth, cached at session start for argument completions (which get no ctx). */
  availableModelSpecs: string[];
  /** Child identities (session file/transcript) already warned about running without rail acknowledgement. */
  subagentAckWarned: Set<string>;
  /** Background subagent runs launched from this process: runId → asyncDir, for the wait tool's status lookup. Survives /new, like the runs. */
  subagentRunDirs: Map<string, string>;
  /** The rail's required-child-extension registration for the current session (src/subagents-interop.ts). */
  subagentRegistration?: { dispose(): void };
  /** Writes a custom entry to pi's session log (pi.appendEntry). Undefined in tests without session wiring. */
  appendEntry?: (customType: string, data: unknown) => void;
  /**
   * Records the rail's own model usage in pi's session cost (pi.appendUsage),
   * wired once by index.ts like appendEntry; read through railUsageRecorder
   * (src/usage-recording.ts), never called directly. Undefined in tests.
   */
  appendUsage?: (record: UsageRecord) => void;
  /**
   * The local replay corpus writer (src/replay-corpus.ts), wired once by
   * index.ts like appendEntry. Undefined in tests without corpus wiring, so
   * nothing a test drives can write into the developer's real agent dir.
   * Process-lifetime: resetSessionState leaves it alone.
   */
  corpus?: CorpusWriter;
  /**
   * Emits the shared-bus blocked signal (`herdr:blocked`) around user-facing
   * asks; wired once by index.ts via wireBlockedSignal, like appendEntry.
   * Undefined in tests and fixtures without bus wiring, which simply skips
   * the signal. Process-lifetime: resetSessionState leaves it alone.
   */
  emitBlocked?: (payload: { active: true; label: string } | { active: false }) => void;
  /**
   * This process's approval mailbox for forwarded subagent asks. Process-
   * lifetime, not session-lifetime — detached children outlive `/new` — so
   * resetSessionState leaves it alone; index.ts owns start and stop.
   */
  approvalMailbox?: ApprovalMailbox;
  /**
   * The freshest ExtensionContext seen by any event handler. The mailbox
   * servicer pulls this at dialog time instead of capturing a ctx at start:
   * contexts are invalidated between sessions, and a pulled slot degrades to
   * "one event stale" rather than "frozen on the first session's ctx".
   */
  lastUiContext?: ExtensionContext;
  /** Serializes approval dialogs (the session's own and forwarded ones); see withDialogLock. */
  dialogQueue: Promise<void>;
  /**
   * Decisions each named grant decided this session (grant id → count), for
   * the grants view. Live only: session replay does not rebuild it, since the
   * `grant` field it would read is telemetry detail (absent with telemetry off).
   */
  grantDecisions: Record<string, number>;
  /**
   * Starts the grant configurator seeded with an action the user just
   * approved ("Allow, and generalise…"). Wired once by the /rail command
   * (src/commands/rail.ts); called only from the approval dialog's own answer
   * (src/approvals.ts), never from anything the session model can reach.
   * Process-lifetime: resetSessionState leaves it alone.
   */
  startGeneralise?: (ctx: ExtensionContext, seed: { tool: string; input: Record<string, unknown> }) => void | Promise<void>;
  /** The configurator run in flight, if any (one at a time); `/rail grant cancel` aborts it. */
  grantAgentRun?: { request: string; abort(): void };
  /** The `/rail eval` run in flight, if any (one at a time); `/rail eval cancel` aborts it. */
  evalRun?: { abort(): void };
}

export function createRailStats(): RailStats {
  return {
    reviewed: 0,
    allowed: 0,
    denied: 0,
    asked: 0,
    stopped: 0,
    blocked: 0,
    errors: 0,
    errorsByKind: {},
    ruleHits: 0,
    classifierHits: 0,
    classifierDenials: 0,
    classifierSkips: 0,
    classifierInputTokens: 0,
    classifierOutputTokens: 0,
    classifierCacheReadTokens: 0,
    classifierCacheWriteTokens: 0,
    modelUsage: {},
    turnRuleHits: 0,
    turnClassifierHits: 0,
    turnClassifierDenials: 0,
    turnBlocked: 0,
  };
}

export function createRuntimeState(): RuntimeState {
  const state = {
    backend: undefined,
    enabled: false,
    disabledForNextAgent: false,
    readOnly: false,
    initialized: false,
    lastError: undefined,
    warnings: [],
    classifier: {},
    capabilities: createCapabilityState(),
    sessionPolicy: createSessionLayer(),
    sessionPolicyPersistent: false,
    approvals: { read: [], write: [] },
    stats: createRailStats(),
    decisions: [],
    traces: [],
    availableModelSpecs: [],
    subagentAckWarned: new Set(),
    subagentRunDirs: new Map(),
    dialogQueue: Promise.resolve(),
    grantDecisions: {},
  } as Omit<RuntimeState, "config" | "baseConfig"> as RuntimeState;
  let base: ResolvedRailConfig | undefined;
  Object.defineProperty(state, "config", {
    enumerable: true,
    get: () => (base ? withSessionLayer(base, state.sessionPolicy) : undefined),
    set: (value: ResolvedRailConfig | undefined) => {
      base = value ? baseConfigOf(value) : undefined;
      // Assignment is also how in-place edits of the base announce themselves
      // (enableRail flipping `enabled`), so a cached derived copy must not survive it.
      if (base) invalidateSessionCache(base);
    },
  });
  Object.defineProperty(state, "baseConfig", { enumerable: false, get: () => base });
  return state;
}

/** Resets per-session fields in place; the state object identity is shared by closures. */
export function resetSessionState(state: RuntimeState): void {
  state.liveView?.close();
  state.liveView = undefined;
  state.enabled = false;
  state.disabledForNextAgent = false;
  state.readOnly = false;
  state.initialized = false;
  state.lastError = undefined;
  state.warnings = [];
  state.classifier = {};
  state.capabilities = createCapabilityState();
  // A new session starts with an empty session layer; resume restores it from
  // the session file (src/session-policy.ts) after this reset.
  state.sessionPolicy = createSessionLayer();
  state.sessionPolicyPersistent = false;
  state.approvals = { read: [], write: [] };
  state.stats = createRailStats();
  state.decisions = [];
  state.traces = [];
  state.lastBashCommand = undefined;
  state.subagentAckWarned = new Set();
  state.dialogQueue = Promise.resolve();
  state.grantDecisions = {};
  state.grantAgentRun?.abort();
  state.grantAgentRun = undefined;
  state.evalRun?.abort();
  state.evalRun = undefined;
}

/**
 * Keeps the session disposition preset in sync with read-only mode. Derived
 * rather than set by the toggle, so anything that flips state.readOnly (the
 * command, a shortcut, a test) gets the preset without having to remember it.
 */
export function syncCapabilityPreset(state: RuntimeState): void {
  if (state.readOnly) applyReadOnlyPreset(state.capabilities);
  else clearPreset(state.capabilities);
}

/** Resets the per-turn counters. A "turn" spans from one user message to the next, not each agent loop iteration. */
export function resetTurnStats(state: RuntimeState): void {
  state.stats.turnRuleHits = 0;
  state.stats.turnClassifierHits = 0;
  state.stats.turnClassifierDenials = 0;
  state.stats.turnBlocked = 0;
}

/**
 * Prepends a spine entry, then trims from the tail. An entry is kept while ANY
 * view still shows it — the caps are per view, not per list, so a burst of
 * judgements cannot evict the classifications the namer tab would still list
 * (and vice versa). Review entries feed both the event window and the namer
 * tab, so they stay while either window wants them.
 */
function pushDecision(state: RuntimeState, entry: DecisionEntry): void {
  state.decisions.unshift(entry);
  let events = 0;
  let reviews = 0;
  let judgements = 0;
  state.decisions = state.decisions.filter((kept) => {
    if (kept.kind === "judgement") return judgements++ < REVIEW_RING_LIMIT;
    if (kept.kind === "review") {
      const wanted = events < RECENT_EVENT_LIMIT || reviews < REVIEW_RING_LIMIT;
      events++;
      reviews++;
      return wanted;
    }
    return events++ < RECENT_EVENT_LIMIT;
  });
}

function pushRecent(state: RuntimeState, event: RailEvent) {
  pushDecision(state, { kind: "event", event });
}

// ── Derived views over the spine ─────────────────────────────────────────────
// Each view is a pure slice of state.decisions, so live recording and session
// replay (which rebuilds the same list) can never disagree per surface. They
// take just { decisions } so DerivedRailState can be viewed the same way.

/** The recent-events window: the status page's event table and the judge's recent-decisions context. */
export function recentEvents(state: Pick<RuntimeState, "decisions">): RailEvent[] {
  const events: RailEvent[] = [];
  for (const entry of state.decisions) {
    if (events.length === RECENT_EVENT_LIMIT) break;
    if (entry.kind === "event") events.push(entry.event);
    else if (entry.kind === "review") {
      const review = entry.review;
      events.push({ at: review.at, toolName: review.toolName, decision: review.decision, capabilities: review.labels, reason: review.reason });
    }
  }
  return events;
}

/** Resolved capability decisions, newest first: the status page's namer tab. */
export function recentClassifications(state: Pick<RuntimeState, "decisions">): ClassificationRecord[] {
  const rows: ClassificationRecord[] = [];
  for (const entry of state.decisions) {
    if (rows.length === REVIEW_RING_LIMIT) break;
    if (entry.kind === "review") rows.push(entry.review);
  }
  return rows;
}

/** Escalation reviews, newest first: the status page's judge tab. */
export function recentJudgements(state: Pick<RuntimeState, "decisions">): JudgementRecord[] {
  const rows: JudgementRecord[] = [];
  for (const entry of state.decisions) {
    if (rows.length === REVIEW_RING_LIMIT) break;
    if (entry.kind === "judgement") rows.push(entry.judgement);
  }
  return rows;
}

/** The most recent resolved capability decision, for /rail model's summary line. */
export function lastRailDecision(state: Pick<RuntimeState, "decisions">): LastRailDecision | undefined {
  for (const entry of state.decisions) {
    if (entry.kind !== "review") continue;
    const review = entry.review;
    return { toolName: review.toolName, at: review.at, labels: review.labels, decision: review.decision, reason: review.reason };
  }
  return undefined;
}

/**
 * One reviewer model call: tokens, dollars, and latency against the model that
 * served it. Recorded where the call returns rather than where the decision
 * lands, so a review whose decision path skips the telemetry finish (an
 * out-of-roots write that ends in the path-approval dialog) still accounts for
 * the tokens it burned.
 */
export function recordModelCall(
  state: RuntimeState,
  params: { role: ReviewerRole; model: string | undefined; latencyMs: number; usage: ClassifierTokenUsage | undefined },
): void {
  const model = params.model ?? "unknown";
  const key = `${params.role}:${model}`;
  const entry = (state.stats.modelUsage[key] ??= {
    model,
    role: params.role,
    calls: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    costUsd: 0,
    unpricedCalls: 0,
    totalLatencyMs: 0,
    maxLatencyMs: 0,
  });
  entry.calls++;
  entry.input += params.usage?.input ?? 0;
  entry.output += params.usage?.output ?? 0;
  entry.cacheRead += params.usage?.cacheRead ?? 0;
  entry.cacheWrite += params.usage?.cacheWrite ?? 0;
  if (typeof params.usage?.costUsd === "number") entry.costUsd += params.usage.costUsd;
  else entry.unpricedCalls++;
  entry.totalLatencyMs += params.latencyMs;
  entry.maxLatencyMs = Math.max(entry.maxLatencyMs, params.latencyMs);
}

/** Per-model rows in a stable order: namer before judge, then busiest first. */
export function modelUsageRows(stats: RailStats): ModelUsageStats[] {
  const roleOrder: Record<ReviewerRole, number> = { namer: 0, judge: 1, configurator: 2, eval: 3 };
  return Object.values(stats.modelUsage).sort(
    (a, b) => roleOrder[a.role] - roleOrder[b.role] || b.calls - a.calls || a.model.localeCompare(b.model),
  );
}

export function recordJudgement(state: RuntimeState, record: JudgementRecord): void {
  pushDecision(state, { kind: "judgement", judgement: record });
}

export function recordDecisionTrace(state: RuntimeState, trace: DecisionTrace): void {
  state.traces.unshift(trace);
  state.traces = state.traces.slice(0, TRACE_LIMIT);
}

// The record* helpers below take an optional `at` timestamp. Live callers
// omit it (Date.now()); session replay (src/session-replay.ts) passes the
// session entry's own timestamp so a rebuilt ring carries the moments the
// decisions actually happened. Replay reuses these exact helpers so the
// derived state cannot drift from what the live path would have produced.

/** A deterministic policy rule hard-blocked the call. */
export function recordPolicyBlock(state: RuntimeState, toolName: string, reason: string, at = Date.now()): void {
  state.stats.ruleHits++;
  state.stats.turnRuleHits++;
  state.stats.blocked++;
  state.stats.turnBlocked++;
  pushRecent(state, { at, toolName, decision: "block", reason });
}

/** An out-of-roots path triggered an interactive approval request. */
export function recordApprovalRequested(state: RuntimeState, toolName: string, kind: AccessKind, path: string, at = Date.now()): void {
  state.stats.ruleHits++;
  state.stats.turnRuleHits++;
  state.stats.asked++;
  pushRecent(state, { at, toolName, decision: "ask", reason: `${kind} approval requested for ${path}` });
}

export function recordApprovalGranted(state: RuntimeState, toolName: string, kind: AccessKind, path: string, at = Date.now()): void {
  pushRecent(state, { at, toolName, decision: "allow", reason: `approved ${kind} path ${path}` });
}

export function recordApprovalDenied(state: RuntimeState): void {
  state.stats.blocked++;
  state.stats.turnBlocked++;
}

/**
 * The user answered a path ask with the stop key. Deliberately not a policy
 * block: `blocked` is the "the rail refused this" counter the status page
 * reports, and a stopped turn is the user refusing to be asked right now.
 */
export function recordApprovalStopped(state: RuntimeState, toolName: string, kind: AccessKind, path: string, at = Date.now()): void {
  state.stats.stopped++;
  pushRecent(state, { at, toolName, decision: "stop", reason: `user stopped the turn at the ${kind} approval for ${path}` });
}

/** A forwarded subagent ask the user answered here; recent ring only — the counters describe this session's own calls. */
export function recordForwardedAsk(state: RuntimeState, params: { toolName: string; approved: boolean; cancelled?: boolean; from: string }): void {
  const outcome = params.cancelled ? "stopped the turn" : params.approved ? "approved" : "denied";
  pushRecent(state, {
    at: Date.now(),
    toolName: params.toolName,
    decision: params.cancelled ? "stop" : params.approved ? "allow" : "deny",
    reason: `forwarded ask from ${params.from}: user ${outcome}`,
  });
}

export interface CapabilityDecisionRecord {
  /** The command or path the call was about, for the recent-classifications ring. */
  target: string;
  labels: CapabilityId[];
  decision: RailOutcome;
  /** The resolved table disposition that produced this decision. */
  disposition: Disposition;
  /** The one label that produced that disposition, when the caller resolved it. */
  decidedBy?: CapabilityId;
  reason: string;
  /** True when a model call (namer and/or judge) was involved; deterministic table hits count as rule hits instead. */
  reviewed: boolean;
  tokenUsage?: ClassifierTokenUsage;
  /** Review latency and namer model, for the recent-classifications ring; 0/undefined for deterministic labels. */
  latencyMs?: number;
  model?: string;
  /** When the decision happened; session replay passes the entry timestamp, live callers omit it. */
  at?: number;
}

/** One resolved capability decision: statusline counters, per-class stats, and the two recent-decision rings. */
export function recordCapabilityDecision(state: RuntimeState, toolName: string, record: CapabilityDecisionRecord): void {
  if (record.reviewed) {
    state.stats.reviewed++;
    state.stats.classifierHits++;
    state.stats.turnClassifierHits++;
  } else {
    state.stats.ruleHits++;
    state.stats.turnRuleHits++;
  }
  state.stats.classifierInputTokens += record.tokenUsage?.input ?? 0;
  state.stats.classifierOutputTokens += record.tokenUsage?.output ?? 0;
  state.stats.classifierCacheReadTokens += record.tokenUsage?.cacheRead ?? 0;
  state.stats.classifierCacheWriteTokens += record.tokenUsage?.cacheWrite ?? 0;
  if (record.decision === "allow") state.stats.allowed++;
  if (record.decision === "deny") {
    state.stats.denied++;
    state.stats.classifierDenials++;
    state.stats.turnClassifierDenials++;
  }
  if (record.decision === "ask") state.stats.asked++;
  if (record.decision === "stop") state.stats.stopped++;
  recordCapabilityHits(state.capabilities, record.labels);
  if (record.decidedBy) recordCapabilityDecided(state.capabilities, record.decidedBy);
  // One spine entry serves the event window, the namer tab, and the
  // last-decision line at once; the views derive their old shapes from it.
  pushDecision(state, {
    kind: "review",
    review: {
      at: record.at ?? Date.now(),
      toolName,
      target: record.target,
      labels: record.labels,
      disposition: record.disposition,
      decision: record.decision,
      reason: record.reason,
      latencyMs: record.latencyMs ?? 0,
      inputTokens: record.tokenUsage?.input ?? 0,
      outputTokens: record.tokenUsage?.output ?? 0,
      model: record.model,
    },
  });
}

/** One decision a named grant decided (see decidingGrant). */
export function recordGrantDecision(state: RuntimeState, grant: string): void {
  state.grantDecisions[grant] = (state.grantDecisions[grant] ?? 0) + 1;
}

/** A read or allowlisted command skipped classifier review deterministically. */
export function recordClassifierSkip(state: RuntimeState): void {
  state.stats.classifierSkips++;
}

/**
 * One classifier failure — namer or judge. `kind` is the coarse cause bucket
 * from classifyClassifierFailure, so a session can say whether its five errors
 * were one provider incident or five different problems.
 */
export function recordClassifierError(state: RuntimeState, toolName: string, reason: string, kind: string, at = Date.now()): void {
  state.stats.errors++;
  state.stats.errorsByKind[kind] = (state.stats.errorsByKind[kind] ?? 0) + 1;
  pushRecent(state, { at, toolName, decision: "error", reason });
}
