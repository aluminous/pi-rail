// Interop with the pi-subagents extension (npm:pi-subagents, >= 0.90). Since
// 0.90 children are pi sessions, not `pi` processes: a foreground child is an
// AgentSession inside the parent pi process, and background children are
// sessions inside one detached runner process. Three channels:
//
// - Enforcement: the parent registers the rail as a *required child
//   extension* for its session, so every native child — foreground ones,
//   which never load ambient extensions, included, and whatever an agent's
//   `extensions:` frontmatter says — loads its own rail instance. pi-rail
//   cannot import `pi-subagents/required-child-extensions` (it is not a
//   dependency and lives in pi's own npm dir), so it writes the registration
//   into the registry that module keeps on globalThis under
//   Symbol.for("pi-subagents.required-child-extensions.v1"), with the same
//   validation and the same frozen shape. pi-subagents being absent is fine:
//   the entry is then never read. External runners (external CLI, external
//   job, machine placement) cannot load extensions at all; with
//   subagents.requireForAllRunners pi-subagents refuses those launches,
//   otherwise they run without the rail and the warning below names them.
// - Child side: the rail emits `subagent:acknowledge-extension` on its
//   session's event bus whenever it is enforcing. In a child, pi-subagents
//   collects the id and reports it back as `runtimeAcknowledgedExtensions`;
//   on a non-child bus nothing listens and the event is a no-op, so no
//   "am I a child" test is needed (a foreground child has no marker of its
//   own: PI_SUBAGENT_CHILD is set only in the runner process).
// - Parent side: finished child results carry `launchResolvedExtensions`
//   (what the launch intended) and, when the child's rail enforced,
//   `runtimeAcknowledgedExtensions`. A result that carries launch evidence,
//   or names an external runner, but no rail acknowledgement ran without the
//   rail: that is worth a warning, since the parent statusline shows an
//   active rail. Results are matched by shape, not tool name: the `subagent`
//   tool's details, the `subagent:async-complete` event the parent's bus
//   gets when a background run finishes, and the wait tool (`bg_wait`, whose
//   name is configurable) whose completions carry no acknowledgement — those
//   are looked up in the run's status.json, found through the asyncDir the
//   launch result reported.
//
// The acknowledgement and the warning are observability, never enforcement:
// failures are swallowed and no tool call is blocked or altered.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RuntimeState } from "./state.ts";

/** Child event bus channel pi-subagents collects extension acknowledgements on. */
export const SUBAGENT_ACK_EVENT = "subagent:acknowledge-extension";
/** Parent event bus channel a finished background run is announced on, with the runner's result file as payload. */
export const SUBAGENT_ASYNC_COMPLETE_EVENT = "subagent:async-complete";
/** Id acknowledged with, and the required-extension id; the parent-side check also accepts an "@version" suffix. */
export const RAIL_ACK_ID = "pi-rail";
/** pi-subagents' required child extension registry (src/shared/required-child-extensions.js). */
export const REQUIRED_CHILD_EXTENSIONS_KEY = Symbol.for("pi-subagents.required-child-extensions.v1");

/** Run states pi-subagents treats as terminal in status.json. */
const TERMINAL_RUN_STATES = new Set(["complete", "failed", "partial", "paused", "stopped", "rejected"]);
/** Launch asyncDirs remembered for the wait tool's status lookup; oldest dropped first. */
const MAX_TRACKED_RUNS = 64;

/**
 * Acknowledges the rail on this session's event bus when the rail is
 * actually enforcing. Deliberately not emitted when the rail is disabled or
 * failed to initialize: the acknowledgement means "bash here is on the rail",
 * not merely "the extension loaded", so the parent-side warning fires for
 * those children too.
 */
export function acknowledgeRailInSubagentChild(pi: Pick<ExtensionAPI, "events">, state: RuntimeState): boolean {
  if (!state.enabled || !state.initialized) return false;
  try {
    pi.events.emit(SUBAGENT_ACK_EVENT, { id: RAIL_ACK_ID });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Required child extension registration
// ---------------------------------------------------------------------------

/** The rail's own entry module: what a child loads. */
export function railExtensionPath(): string {
  return fileURLToPath(new URL("../index.ts", import.meta.url));
}

export type RequiredRegistration = { ok: true; dispose(): void } | { ok: false; reason: string };

interface RegistryStore {
  version: 1;
  bySession: Map<string, ReadonlyArray<Readonly<{ id: string; path: string; requireForAllRunners?: true }>>>;
}

function registryStore(root: Record<symbol, unknown>): RegistryStore | string {
  const existing = root[REQUIRED_CHILD_EXTENSIONS_KEY];
  if (existing === undefined) {
    // Same shape pi-subagents creates on first use, so whichever side comes
    // first, both meet in one store.
    const created: RegistryStore = { version: 1, bySession: new Map() };
    root[REQUIRED_CHILD_EXTENSIONS_KEY] = created;
    return created;
  }
  const record = existing as Partial<RegistryStore> | null;
  if (!record || typeof record !== "object" || record.version !== 1 || !(record.bySession instanceof Map)) {
    return "pi-subagents' required child extension registry has an unsupported version";
  }
  return record as RegistryStore;
}

/**
 * Registers the rail as a required child extension for `sessionId`, the
 * parent session pi-subagents resolves registrations by
 * (ctx.sessionManager.getSessionId()). Mirrors registerRequiredChildExtensions:
 * a canonical existing file, a frozen snapshot, one registration per session,
 * and an identity-checked dispose.
 */
export function registerRailAsRequiredChildExtension(params: {
  sessionId: string;
  extensionPath?: string;
  requireForAllRunners: boolean;
  root?: Record<symbol, unknown>;
}): RequiredRegistration {
  const sessionId = params.sessionId;
  if (!sessionId || sessionId.trim() !== sessionId || sessionId.length > 256 || sessionId.includes("\0")) {
    return { ok: false, reason: "this session has no usable session id" };
  }
  let canonical: string;
  try {
    canonical = fs.realpathSync(path.resolve(params.extensionPath ?? railExtensionPath()));
    if (!fs.statSync(canonical).isFile()) return { ok: false, reason: `${canonical} is not a file` };
  } catch (error) {
    return { ok: false, reason: `the rail's entry module could not be resolved (${error instanceof Error ? error.message : String(error)})` };
  }
  const store = registryStore(params.root ?? (globalThis as Record<symbol, unknown>));
  if (typeof store === "string") return { ok: false, reason: store };
  if (store.bySession.has(sessionId)) {
    // pi-subagents allows one registration per session; another host
    // extension owns this one, and merging into it would let its dispose drop
    // the rail (or ours drop it).
    return { ok: false, reason: "another extension already registered required child extensions for this session" };
  }
  const entry = params.requireForAllRunners ? { id: RAIL_ACK_ID, path: canonical, requireForAllRunners: true as const } : { id: RAIL_ACK_ID, path: canonical };
  const snapshot = Object.freeze([Object.freeze(entry)]);
  store.bySession.set(sessionId, snapshot);
  return {
    ok: true,
    dispose() {
      if (store.bySession.get(sessionId) === snapshot) store.bySession.delete(sessionId);
    },
  };
}

/** The startup warning when registration failed: what still happens, and the manual fix. */
export function describeRegistrationFailure(reason: string): string {
  return [
    `Pi Rail could not register itself for pi-subagents children (${reason}).`,
    "Foreground subagents will run without the rail, and background ones only load it as an ambient extension unless an agent's 'extensions:' list leaves it out.",
    `To load it into every child, add its path to "subagents.defaultSubagentOnlyExtensions" in your pi settings: ${safeRailPath()}`,
  ].join(" ");
}

function safeRailPath(): string {
  try {
    return railExtensionPath();
  } catch {
    return "<pi-rail>/index.ts";
  }
}

// ---------------------------------------------------------------------------
// Parent side: which finished children ran without the rail
// ---------------------------------------------------------------------------

export interface UnacknowledgedSubagent {
  agent: string;
  /** Stable identity for once-per-child dedupe; undefined when the result has none (then it re-warns). */
  key: string | undefined;
  /** The child ran on an external runner (external CLI or job), which cannot load extensions. */
  externalRunner: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasRailAck(entry: Record<string, unknown>): boolean {
  const ack = entry.runtimeAcknowledgedExtensions;
  if (!isRecord(ack) || !Array.isArray(ack.ids)) return false;
  return ack.ids.some((id) => id === RAIL_ACK_ID || (typeof id === "string" && id.startsWith(`${RAIL_ACK_ID}@`)));
}

function externalRunnerOf(entry: Record<string, unknown>): string | undefined {
  if (isRecord(entry.runner) && typeof entry.runner.type === "string" && entry.runner.type !== "pi") return entry.runner.type;
  if (isRecord(entry.externalJob)) return "external-job";
  if (isRecord(entry.externalProcess)) return "external-cli";
  return undefined;
}

function entryKey(entry: Record<string, unknown>, fallback: string | undefined): string | undefined {
  for (const field of ["sessionFile", "transcriptPath"] as const) {
    if (typeof entry[field] === "string" && entry[field]) return entry[field] as string;
  }
  if (typeof entry.runId === "string" && entry.runId) return `run:${entry.runId}`;
  return fallback;
}

/**
 * Finished children in one list of result entries that ran without the rail.
 * An entry counts only when it carries evidence either way — launch intent
 * (`launchResolvedExtensions`, which every channel that reports the
 * acknowledgement also reports) or an external runner. Entries without
 * either come from channels that drop extension data (a workflow's awaited
 * background children, for instance) and say nothing about the rail.
 * Unfinished entries are skipped: the acknowledgement is only reported once
 * the child settles.
 */
export function findUnacknowledgedEntries(entries: unknown, options: { finished?: boolean; keyPrefix?: string } = {}): UnacknowledgedSubagent[] {
  if (!Array.isArray(entries)) return [];
  const missing: UnacknowledgedSubagent[] = [];
  entries.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    if (raw.detached === true) return;
    const settled = options.finished === true || raw.exitCode !== undefined || raw.error !== undefined || raw.success !== undefined;
    if (!settled) return;
    if (isRecord(raw.progress) && raw.progress.status === "running") return;
    if (hasRailAck(raw)) return;
    const externalRunner = externalRunnerOf(raw);
    if (!externalRunner && !isRecord(raw.launchResolvedExtensions)) return;
    missing.push({
      agent: typeof raw.agent === "string" && raw.agent ? raw.agent : "unknown",
      key: entryKey(raw, options.keyPrefix ? `${options.keyPrefix}#${index}` : undefined),
      externalRunner,
    });
  });
  return missing;
}

/** A `subagent` tool result's details, or a `subagent:async-complete` payload: both list children in `results`. */
export function findUnacknowledgedSubagents(details: unknown): UnacknowledgedSubagent[] {
  if (!isRecord(details)) return [];
  const runId = typeof details.runId === "string" ? details.runId : typeof details.id === "string" ? details.id : undefined;
  return findUnacknowledgedEntries(details.results, { keyPrefix: runId ? `run:${runId}` : undefined });
}

/** The wait tool's result: `{ mode: "management", results: [], completions?: [{ runId, ... }] }`. Returns the completed run ids. */
export function waitCompletionRunIds(details: unknown): string[] {
  if (!isRecord(details) || details.mode !== "management" || !Array.isArray(details.completions)) return [];
  return details.completions.flatMap((completion) => (isRecord(completion) && typeof completion.runId === "string" && completion.runId ? [completion.runId] : []));
}

/** A background launch's details name the run's asyncDir; remember it for the wait tool's lookup. */
export function trackBackgroundLaunch(details: unknown, state: RuntimeState): void {
  if (!isRecord(details) || typeof details.asyncDir !== "string" || !path.isAbsolute(details.asyncDir)) return;
  const runId = typeof details.runId === "string" ? details.runId : typeof details.asyncId === "string" ? details.asyncId : undefined;
  if (!runId) return;
  state.subagentRunDirs.delete(runId);
  state.subagentRunDirs.set(runId, details.asyncDir);
  while (state.subagentRunDirs.size > MAX_TRACKED_RUNS) {
    const oldest = state.subagentRunDirs.keys().next().value;
    if (oldest === undefined) break;
    state.subagentRunDirs.delete(oldest);
  }
}

/** A terminal run's status.json: `{ state, steps: [{ agent, sessionFile, launchResolvedExtensions?, runtimeAcknowledgedExtensions?, runner? }] }`. */
export async function readRunStatusUnacknowledged(asyncDir: string, runId: string): Promise<UnacknowledgedSubagent[]> {
  const raw = await fs.promises.readFile(path.join(asyncDir, "status.json"), "utf8");
  const status: unknown = JSON.parse(raw);
  if (!isRecord(status) || typeof status.state !== "string" || !TERMINAL_RUN_STATES.has(status.state)) return [];
  return findUnacknowledgedEntries(status.steps, { finished: true, keyPrefix: `run:${runId}` });
}

interface NotifyContext {
  ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
}

function agentList(entries: UnacknowledgedSubagent[]): string {
  return [...new Set(entries.map((entry) => entry.agent))].join(", ");
}

/** Warns once per child for the entries not yet warned about. */
export function reportUnacknowledged(entries: UnacknowledgedSubagent[], ctx: NotifyContext | undefined, state: RuntimeState): void {
  if (!ctx || !state.config?.enabled || !state.enabled) return;
  const fresh = entries.filter((entry) => entry.key === undefined || !state.subagentAckWarned.has(entry.key));
  if (fresh.length === 0) return;
  for (const entry of fresh) {
    if (entry.key !== undefined) state.subagentAckWarned.add(entry.key);
  }
  const external = fresh.filter((entry) => entry.externalRunner);
  const native = fresh.filter((entry) => !entry.externalRunner);
  const parts: string[] = [];
  if (external.length > 0) {
    parts.push(`${agentList(external)} (an external runner, which cannot load extensions; set "subagents": { "requireForAllRunners": true } in rail config to refuse such launches)`);
  }
  if (native.length > 0) {
    parts.push(`${agentList(native)} (the rail did not load or was not enforcing there: disabled by config, failed to initialize, or not registered for children — see the startup warnings)`);
  }
  try {
    ctx.ui.notify(`Pi Rail was not active in finished subagent children: ${parts.join("; ")}. Their bash and file actions ran without the rail.`, "warning");
  } catch {
    // A stale context: observability only.
  }
}

/**
 * Parent-side check for a tool_result event: warns once per child when a
 * subagent finished without acknowledging the rail. Matches on result shape,
 * so a renamed wait tool works too; a wait result's completions are checked
 * against status.json off the event path.
 */
export function warnUnacknowledgedSubagents(event: { toolName: string; details?: unknown }, ctx: NotifyContext, state: RuntimeState): void {
  if (!state.config?.enabled || !state.enabled) return;
  try {
    trackBackgroundLaunch(event.details, state);
    reportUnacknowledged(findUnacknowledgedSubagents(event.details), ctx, state);
    for (const runId of waitCompletionRunIds(event.details)) {
      const asyncDir = state.subagentRunDirs.get(runId);
      if (!asyncDir) continue;
      void readRunStatusUnacknowledged(asyncDir, runId)
        .then((entries) => reportUnacknowledged(entries, ctx, state))
        .catch(() => undefined);
    }
  } catch {
    // Observability only.
  }
}

/** Subscribes to finished background runs on the parent's bus; the payload is the runner's full result file. */
export function watchSubagentCompletions(pi: Pick<ExtensionAPI, "events">, state: RuntimeState): void {
  try {
    pi.events.on(SUBAGENT_ASYNC_COMPLETE_EVENT, (payload: unknown) => {
      try {
        reportUnacknowledged(findUnacknowledgedSubagents(payload), state.lastUiContext, state);
      } catch {
        // Observability only.
      }
    });
  } catch {
    // No bus: nothing to watch.
  }
}
