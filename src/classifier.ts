import { complete, type Message, type Model, type Api, type ProviderHeaders } from "@earendil-works/pi-ai/compat";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  capabilityRegistry,
  capabilityRegistryIds,
  namerRegistry,
  getEffectiveDisposition,
  type CapabilityId,
  type CapabilityState,
} from "./capabilities.ts";
import type { ResolvedRailConfig } from "./config.ts";
import {
  buildJudgeSystemPrompt,
  buildJudgeText,
  buildNamerSystemPrompt,
  buildNamerText,
  ClassifierModelUnavailableError,
  ClassifierRetryableError,
  classifierRetryClass,
  isModelUnavailableError,
  isRetryableClassifierError,
  JUDGE_SYSTEM_PROMPT,
  NAMER_SYSTEM_PROMPT,
  parseJudgeResult,
  parseNamerResult,
  projectForReview,
  retryFailureKind,
  tagClassifierFailure,
  type ClassifierTokenUsage,
  type JudgeResult,
  type NamerResult,
} from "./classifier-protocol.ts";
import { resolveAutoClassifierModel, resolveAutoGrantModel } from "./classifier-models.ts";
import { screenLexiconSummary } from "./content-screen.ts";
import { IdleTimeoutError, streamingComplete } from "./streaming-complete.ts";
import { recordUsage, type UsageRecorder } from "./usage-recording.ts";
import { formatError, textPrefix } from "./util.ts";

export {
  isClassifierModelUnavailable,
  projectToolCall,
  type RailDecision,
  type RailOutcome,
  type JudgeResult,
  type NamerResult,
  type ReviewProjection,
} from "./classifier-protocol.ts";

/**
 * The `*Override` fields are the reviewer-model picker's session values
 * (src/reviewer-seats.ts): set by `/rail model`, winning over the config for
 * this session only, written to the global config by `/rail model save` or
 * Ctrl+S on the page. They are settings rather than policy, so they live here
 * and not in the session policy layer — a new session or reload starts clean
 * (resetSessionState), and branch replay leaves them alone.
 */
export interface ClassifierState {
  /** Namer on/off for this session ("off" on the namer tab). */
  enabledOverride?: boolean;
  /** Namer model spec for this session. */
  modelOverride?: string;
  /**
   * Session override for the judge model. Wins over
   * config.classifier.judgeModel. There is no "off" here on purpose: the
   * judge cannot be disabled, only re-pointed.
   */
  judgeModelOverride?: string;
  /** Session override for the grant configurator's model (classifier.grantModel). */
  grantModelOverride?: string;
  lastError?: string;
  /**
   * Session-scoped, user-authored guidance collected from allow/deny-with-
   * comment answers to rail prompts. Injected into the namer and the judge.
   */
  sessionGuidance?: string[];
}

const SESSION_GUIDANCE_LIMIT = 12;

/** Records an allow/deny comment from a rail prompt as classifier guidance for the rest of the session. */
export function addSessionGuidance(state: ClassifierState, decision: "allowed" | "denied", toolName: string, subject: string, comment: string): void {
  const entry = `User ${decision} ${toolName} (${textPrefix(subject, 120)}) with comment: ${textPrefix(comment.trim(), 400)}`;
  state.sessionGuidance = [...(state.sessionGuidance ?? []), entry].slice(-SESSION_GUIDANCE_LIMIT);
}

/**
 * Guidance the user volunteered rather than one collected from an approval
 * answer (`/rail guide`). Same ring and same limit, so a session that talks a
 * lot to the rail still cannot grow the payload without bound.
 */
export function addUserGuidance(state: ClassifierState, text: string): void {
  const entry = `User guidance: ${textPrefix(text.trim(), 400)}`;
  state.sessionGuidance = [...(state.sessionGuidance ?? []), entry].slice(-SESSION_GUIDANCE_LIMIT);
}

/** Drops all session guidance; returns how many entries went away, for the notification. */
export function clearSessionGuidance(state: ClassifierState): number {
  const count = state.sessionGuidance?.length ?? 0;
  state.sessionGuidance = undefined;
  return count;
}

/** Guidance entries currently in the ring, and the cap they are counted against. */
export function sessionGuidanceCount(state: ClassifierState): { count: number; limit: number } {
  return { count: state.sessionGuidance?.length ?? 0, limit: SESSION_GUIDANCE_LIMIT };
}

export type CompleteFn = typeof complete;

export interface ClassifierAuthResult {
  ok: boolean;
  apiKey?: string;
  // ProviderHeaders values may be null (header-deletion markers); pi-ai 0.84+
  // wants them passed through unchanged so it can suppress provider defaults.
  headers?: ProviderHeaders;
  error?: string;
}

/**
 * Everything the review flow needs from the outside world. Production code
 * adapts ExtensionContext via createClassifierIO; tests and the eval runner
 * provide scripted implementations.
 */
export interface ClassifierIO {
  cwd: string;
  signal: AbortSignal | undefined;
  complete: CompleteFn;
  /**
   * When true, `complete` enforces its own per-call deadline (the streaming
   * idle timeout) and rejects with IdleTimeoutError on a stall; the request
   * flow must not wrap it in a total-request timeout, or slow-but-progressing
   * responses would still be cut off.
   */
  completeSelfTimes?: boolean;
  getAuth(model: Model<Api>): Promise<ClassifierAuthResult>;
  /** Every completed call's usage, for pi's session cost (src/usage-recording.ts). */
  recordUsage?: UsageRecorder;
  notify(message: string, level: "info" | "warning" | "error"): void;
  recentUserMessages(): string[];
  sleep(ms: number, signal: AbortSignal | undefined): Promise<void>;
}

function currentModel(ctx: ExtensionContext): Model<Api> | undefined {
  if (!ctx.model || ctx.model.provider === "unknown" || ctx.model.id === "unknown") return undefined;
  return ctx.model;
}

export function resolveClassifierModel(ctx: ExtensionContext, config: ResolvedRailConfig, state: ClassifierState): Model<Api> | undefined {
  return resolveModelSpec(ctx, state.modelOverride ?? config.classifier.model);
}

/**
 * The spec the judge will use: session override first, then config. Exported
 * so display surfaces label the same model the judge will actually reach for.
 */
export function judgeModelSpec(config: ResolvedRailConfig, state: ClassifierState): string {
  return state.judgeModelOverride ?? config.classifier.judgeModel;
}

/**
 * The judge runs rarely and on the consequential tail, so it defaults to
 * "current" — the session's own (strong) model — rather than the cheap namer
 * model. Same spec grammar as classifier.model.
 */
export function resolveJudgeModel(ctx: ExtensionContext, config: ResolvedRailConfig, state: ClassifierState): Model<Api> | undefined {
  return resolveModelSpec(ctx, judgeModelSpec(config, state));
}

/**
 * The grant configurator's model (`classifier.grantModel`, same grammar).
 * "auto" reads its own known-good list (AUTO_GRANT_MODEL_PREFERENCES), not the
 * namer's: writing policy is a different job from labelling one action, and a
 * model earns that list only through eval/grant-run.ts.
 */
export function resolveGrantModel(ctx: ExtensionContext, config: ResolvedRailConfig, state?: ClassifierState): Model<Api> | undefined {
  return resolveModelSpec(ctx, grantModelSpec(config, state), resolveAutoGrantModel);
}

/** The configurator's spec: session override first, then config (same rule as judgeModelSpec). */
export function grantModelSpec(config: ResolvedRailConfig, state?: ClassifierState): string {
  return state?.grantModelOverride ?? config.classifier.grantModel;
}

function resolveModelSpec(
  ctx: ExtensionContext,
  spec: string,
  auto: (available: Model<Api>[]) => Model<Api> | undefined = resolveAutoClassifierModel,
): Model<Api> | undefined {
  if (spec === "auto") {
    // Best known-good model among those with configured auth; falls back to
    // the session's current model when none of the preferences is available.
    return auto(ctx.modelRegistry.getAvailable()) ?? currentModel(ctx);
  }
  if (spec === "current") return currentModel(ctx);
  const slash = spec.indexOf("/");
  if (slash <= 0) return undefined;
  return ctx.modelRegistry.find(spec.slice(0, slash), spec.slice(slash + 1));
}

/** How many of the user's messages the reviewers see. */
const RECENT_USER_MESSAGES = 6;

function recentUserMessagesFromSession(ctx: ExtensionContext): string[] {
  const entries = ctx.sessionManager.getBranch() as Array<Record<string, any>>;
  const users: string[] = [];
  // Newest first, over the whole branch: every tool call adds several entries,
  // so a window over entries loses the user's request within one long turn.
  for (let i = entries.length - 1; i >= 0 && users.length < RECENT_USER_MESSAGES; i--) {
    const message = entries[i]!.message;
    if (!message || message.role !== "user") continue;
    const parts = Array.isArray(message.content) ? message.content : [];
    const text = parts
      .filter((part: any) => part?.type === "text" && typeof part.text === "string")
      .map((part: any) => part.text)
      .join("\n");
    if (text.trim()) users.unshift(textPrefix(text.trim(), 1000));
  }
  return users;
}

export async function defaultSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) throw new Error("classifier review aborted");
  await new Promise<void>((resolve, reject) => {
    let timeout: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("classifier review aborted"));
    };
    timeout = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createClassifierIO(ctx: ExtensionContext, completeFn?: CompleteFn, timeoutMs = 8000, recordUsageFn?: UsageRecorder): ClassifierIO {
  // An injected complete fn (tests, the eval runner) is treated as a plain
  // completion API and gets the total-request timeout in completeTextOnce.
  // The default path streams instead, bounding each call with an idle
  // timeout that resets on every token (see streaming-complete.ts).
  const streaming = completeFn === undefined;
  return {
    cwd: ctx.cwd,
    signal: ctx.signal,
    complete: completeFn ?? streamingComplete({ idleTimeoutMs: timeoutMs }),
    completeSelfTimes: streaming,
    getAuth: async (model) => {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      return auth.ok ? { ok: true, apiKey: auth.apiKey, headers: auth.headers } : { ok: false, error: auth.error };
    },
    ...(recordUsageFn ? { recordUsage: recordUsageFn } : {}),
    notify: (message, level) => ctx.ui.notify(message, level),
    recentUserMessages: () => recentUserMessagesFromSession(ctx),
    sleep: defaultSleep,
  };
}

function userMessage(text: string): Message {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

async function completeTextOnce(params: {
  model: Model<Api>;
  io: ClassifierIO;
  systemPrompt: string;
  messages: Message[];
  timeoutMs: number;
}): Promise<{ text: string; usage?: ClassifierTokenUsage }> {
  const auth = await params.io.getAuth(params.model);
  if (!auth.ok || !auth.apiKey) throw new ClassifierModelUnavailableError(auth.ok ? `No API key for ${params.model.provider}` : auth.error ?? "auth failed");
  const controller = new AbortController();
  // A self-timing complete (the streaming idle timeout) must not also get a
  // total deadline here — that would reintroduce the cap it exists to remove.
  const selfTiming = params.io.completeSelfTimes === true;
  let didTimeout = false;
  const timeout = selfTiming
    ? undefined
    : setTimeout(() => {
        didTimeout = true;
        controller.abort();
      }, params.timeoutMs);
  const onParentAbort = () => controller.abort();
  params.io.signal?.addEventListener("abort", onParentAbort, { once: true });
  try {
    const response = await params.io.complete(
      params.model,
      { systemPrompt: params.systemPrompt, messages: params.messages },
      // No temperature: pi-ai's Anthropic adapter is the only one that drops it
      // when the model refuses it, so pinning it here 400s every reasoning model
      // on every other provider — and it never bought determinism anyway. The
      // retry loop below, which feeds a malformed reply back, is what makes the
      // reviewer's output parseable.
      { apiKey: auth.apiKey, headers: auth.headers, signal: controller.signal },
    );
    // Recorded before any verdict on the reply: a call that errored or failed
    // to parse was still billed.
    recordUsage(params.io.recordUsage, params.model, response.usage);
    if (response.stopReason === "aborted") {
      if (didTimeout) throw new ClassifierRetryableError(`reviewer timed out after ${params.timeoutMs}ms`, params.timeoutMs);
      throw new Error("classifier review aborted");
    }
    if (response.stopReason === "error") {
      // Surface the provider error so retry/unavailable classification sees
      // the real cause instead of a misleading JSON parse failure.
      throw new Error((response as { errorMessage?: string }).errorMessage ?? "provider returned an error with no message");
    }
    return {
      text: response.content.filter((c): c is { type: "text"; text: string } => c.type === "text").map((c) => c.text).join("\n"),
      usage: toClassifierUsage(response.usage),
    };
  } catch (error) {
    if (didTimeout) throw new ClassifierRetryableError(`reviewer timed out after ${params.timeoutMs}ms`, params.timeoutMs);
    if (params.io.signal?.aborted) throw new Error("classifier review aborted");
    if (error instanceof IdleTimeoutError) throw new ClassifierRetryableError(`reviewer stream stalled for ${error.timeoutMs}ms`, error.timeoutMs);
    if (isModelUnavailableError(error)) throw new ClassifierModelUnavailableError(formatError(error));
    throw error;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    params.io.signal?.removeEventListener("abort", onParentAbort);
  }
}

interface RetryBudget {
  attempts: number;
  maxAttempts: number;
}

export function modelSpec(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}

/**
 * One notification per failed attempt, carrying the kind, the cause-enriched
 * detail, and the backoff — there used to be a second, contentless "retry N/5"
 * line, which told the user a retry was happening without ever saying why.
 *
 * Every error that leaves this function is tagged with how many attempts it
 * burned and against which model, because the surfaces that report it (the
 * block reason, lastError, telemetry) are frames away from the budget.
 *
 * The parse step runs inside the loop: a protocol violation is as retryable
 * as a transport failure, but re-asking the identical prompt would court the
 * same malformed reply, so the failed reply and the validation error are fed
 * back to the reviewer on the next attempt. That retry is `immediate` — there
 * is no remote condition waiting to clear, and making a confused reviewer cost
 * 21s of backoff on every tool call is latency for nothing.
 */
async function completeText<T>(params: {
  model: Model<Api>;
  io: ClassifierIO;
  systemPrompt: string;
  text: string;
  timeoutMs: number;
  budget: RetryBudget;
  /** Fail-closed validation of one reply; a throw is retried like a transport failure. */
  parse: (text: string) => T;
}): Promise<{ value: T; usage: ClassifierTokenUsage }> {
  const messages: Message[] = [userMessage(params.text)];
  // Every completed call is billed, including the ones whose reply failed to
  // parse, so the total accrues per attempt rather than on the way out.
  const usage: ClassifierTokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  // Counts only the attempts that actually slept, so a parse failure early in
  // the budget does not advance the backoff schedule a later 503 depends on.
  let delayedRetries = 0;
  while (params.budget.attempts < params.budget.maxAttempts) {
    params.budget.attempts++;
    const attempt = params.budget.attempts;
    try {
      const response = await completeTextOnce({ model: params.model, io: params.io, systemPrompt: params.systemPrompt, messages, timeoutMs: params.timeoutMs });
      addUsage(usage, response.usage);
      try {
        return { value: params.parse(response.text), usage };
      } catch (parseError) {
        messages.push(userMessage(
          `Your previous reply could not be parsed: ${formatError(parseError)}\n\nYour reply was:\n${textPrefix(response.text, 2000)}\n\nReply with ONLY the JSON object described above: no prose, no markdown fences.`,
        ));
        throw parseError;
      }
    } catch (error) {
      const terminal = error instanceof ClassifierModelUnavailableError || !isRetryableClassifierError(error) || attempt >= params.budget.maxAttempts;
      if (terminal) throw tagClassifierFailure(error, { attempts: attempt, maxAttempts: params.budget.maxAttempts, model: modelSpec(params.model) });
      const delayMs = classifierRetryClass(error) === "immediate" ? 0 : 250 * 4 ** delayedRetries++;
      params.io.notify(
        `Rail classifier attempt ${attempt}/${params.budget.maxAttempts} failed (${retryFailureKind(error)}): ${formatError(error)}. ${delayMs > 0 ? `Retrying in ${delayMs}ms.` : "Retrying."}`,
        "warning",
      );
      if (delayMs > 0) await params.io.sleep(delayMs, params.io.signal);
    }
  }
  throw new Error("classifier retry loop exhausted");
}

/**
 * pi-ai's Usage, narrowed to what the rail accounts for. `cost` is dollars and
 * is the one field a provider may not report at all; carrying it through as an
 * optional keeps "unpriced" distinguishable from "free" in the per-model view.
 */
export function toClassifierUsage(usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } } | undefined): ClassifierTokenUsage | undefined {
  if (!usage) return undefined;
  const cost = usage.cost?.total;
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    ...(typeof cost === "number" ? { costUsd: cost } : {}),
  };
}

function addUsage(total: ClassifierTokenUsage, part: ClassifierTokenUsage | undefined): void {
  total.input += part?.input ?? 0;
  total.output += part?.output ?? 0;
  total.cacheRead = (total.cacheRead ?? 0) + (part?.cacheRead ?? 0);
  total.cacheWrite = (total.cacheWrite ?? 0) + (part?.cacheWrite ?? 0);
  // Left undefined when no attempt was priced, so the review reads as unpriced
  // rather than as costing exactly nothing.
  if (typeof part?.costUsd === "number") total.costUsd = (total.costUsd ?? 0) + part.costUsd;
}

/**
 * The namer: ONE model call that labels an action against the taxonomy. The
 * injectable IO boundary is the entry point for orchestration tests and the
 * offline eval runner.
 */
export async function runNaming(params: {
  io: ClassifierIO;
  model: Model<Api>;
  config: ResolvedRailConfig;
  toolName: string;
  input: unknown;
  /** The command runs directly on the machine, outside the sandbox: the reviewer is told. */
  unsandboxed?: boolean;
  sessionGuidance?: string[];
}): Promise<NamerResult> {
  const projection = projectForReview(params.toolName, params.input, params.io.cwd, params.config, params.unsandboxed);
  // Rules-only classes are not the namer's vocabulary: absent from its prompt,
  // and a label naming one is dropped at parse like any unknown id.
  const registry = namerRegistry(capabilityRegistry(params.config));
  const budget: RetryBudget = { attempts: 0, maxAttempts: 5 };
  const response = await completeText({
    model: params.model,
    io: params.io,
    // The static context (classes, policy, cwd) rides in the system prompt so
    // Anthropic's system breakpoint caches it; see the contract in
    // classifier-protocol.ts.
    systemPrompt: buildNamerSystemPrompt(registry, projection.policySummary, projection.cwd),
    text: buildNamerText(params.io.recentUserMessages(), projection, params.sessionGuidance ?? []),
    timeoutMs: params.config.classifier.timeoutMs,
    budget,
    parse: (text) => parseNamerResult(text, capabilityRegistryIds(registry)),
  });
  return { ...response.value, tokenUsage: response.usage, attempts: budget.attempts };
}

/** The judge: the escalation review the `judge` disposition delegates to. */
export async function runJudging(params: {
  io: ClassifierIO;
  model: Model<Api>;
  config: ResolvedRailConfig;
  toolName: string;
  input: unknown;
  labels: CapabilityId[];
  authorizationEvidence?: string;
  /** The command runs directly on the machine, outside the sandbox: the reviewer is told. */
  unsandboxed?: boolean;
  sessionGuidance?: string[];
  recentGuardDecisions?: string[];
}): Promise<JudgeResult> {
  const projection = projectForReview(params.toolName, params.input, params.io.cwd, params.config, params.unsandboxed);
  const registry = capabilityRegistry(params.config);
  const budget: RetryBudget = { attempts: 0, maxAttempts: 5 };
  const response = await completeText({
    model: params.model,
    io: params.io,
    // Same split as the namer: static context in the system prompt, volatile
    // parts in the user message.
    systemPrompt: buildJudgeSystemPrompt(registry, projection.policySummary, projection.cwd),
    text: buildJudgeText({
      recentUserMessages: params.io.recentUserMessages(),
      projection,
      sessionGuidance: params.sessionGuidance,
      recentGuardDecisions: params.recentGuardDecisions ?? [],
      labels: params.labels,
      authorizationEvidence: params.authorizationEvidence,
    }),
    timeoutMs: params.config.classifier.timeoutMs,
    budget,
    parse: parseJudgeResult,
  });
  return { ...response.value, tokenUsage: response.usage, attempts: budget.attempts };
}

export async function nameToolCall(params: {
  ctx: ExtensionContext;
  config: ResolvedRailConfig;
  state: ClassifierState;
  toolName: string;
  input: unknown;
  completeFn?: CompleteFn;
  /** Usage of every call made, for pi's session cost (railUsageRecorder). */
  recordUsage?: UsageRecorder;
  /** The command runs directly on the machine, outside the sandbox: the reviewer is told. */
  unsandboxed?: boolean;
}): Promise<NamerResult> {
  const model = resolveClassifierModel(params.ctx, params.config, params.state);
  if (!model) throw new ClassifierModelUnavailableError(`Classifier model not found: ${params.state.modelOverride ?? params.config.classifier.model}`);
  return runNaming({
    io: createClassifierIO(params.ctx, params.completeFn, params.config.classifier.timeoutMs, params.recordUsage),
    model,
    config: params.config,
    toolName: params.toolName,
    input: params.input,
    unsandboxed: params.unsandboxed,
    sessionGuidance: params.state.sessionGuidance,
  });
}

export async function judgeToolCall(params: {
  ctx: ExtensionContext;
  config: ResolvedRailConfig;
  state: ClassifierState;
  toolName: string;
  input: unknown;
  labels: CapabilityId[];
  authorizationEvidence?: string;
  recentGuardDecisions?: string[];
  completeFn?: CompleteFn;
  /** Usage of every call made, for pi's session cost (railUsageRecorder). */
  recordUsage?: UsageRecorder;
  /** The command runs directly on the machine, outside the sandbox: the reviewer is told. */
  unsandboxed?: boolean;
}): Promise<JudgeResult> {
  const model = resolveJudgeModel(params.ctx, params.config, params.state);
  if (!model) throw new ClassifierModelUnavailableError(`Judge model not found: ${judgeModelSpec(params.config, params.state)}`);
  return runJudging({
    io: createClassifierIO(params.ctx, params.completeFn, params.config.classifier.timeoutMs, params.recordUsage),
    model,
    config: params.config,
    toolName: params.toolName,
    input: params.input,
    unsandboxed: params.unsandboxed,
    labels: params.labels,
    authorizationEvidence: params.authorizationEvidence,
    sessionGuidance: params.state.sessionGuidance,
    recentGuardDecisions: params.recentGuardDecisions,
  });
}

/**
 * What /rail critique reviews: the prompts, the class definitions, the table,
 * and the screen's coverage. Shows the instruction prompts alone rather than
 * the composed system prompts: the static context block appended at review
 * time (see buildNamerSystemPrompt) is the class definitions this text already
 * tabulates below, plus a policy summary and cwd the critique cannot improve.
 */
export function buildCapabilityPromptForCritique(config: ResolvedRailConfig, capabilities: CapabilityState | undefined): string {
  const table = capabilityRegistry(config).map((entry) => {
    const effective = getEffectiveDisposition(config, capabilities, entry.id);
    return `- ${entry.id}: ${effective.disposition} (${effective.scope})\n  ${entry.definition}`;
  });
  const screen = screenLexiconSummary().map((group) => `- ${group.kind}:\n${group.entries.map((line) => `    - ${line}`).join("\n")}`);
  return [
    "## Namer system prompt",
    NAMER_SYSTEM_PROMPT,
    "",
    "## Judge system prompt",
    JUDGE_SYSTEM_PROMPT,
    "",
    "(At review time each system prompt above also carries a static session-context block — the class definitions listed below, the active policy summary, and the cwd.)",
    "",
    "## Capability classes and their effective dispositions",
    ...table,
    "",
    "## Deterministic content screen (routes writes/edits to the namer when it trips)",
    ...screen,
  ].join("\n");
}

export function classifierEnabled(config: ResolvedRailConfig | undefined, state: ClassifierState): boolean {
  if (!config) return false;
  return state.enabledOverride ?? config.classifier.enabled;
}
