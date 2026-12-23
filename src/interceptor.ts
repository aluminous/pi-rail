import path from "node:path";
import { getAgentDir, getPackageDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { forwardedAskSource } from "./approval-mailbox.ts";
import { askRailApproval } from "./approvals.ts";
import {
  capabilityName,
  capabilityRegistry,
  getEffectiveDisposition,
  recordCapabilityDecided,
  recordCapabilityHits,
  recordCapabilityOutcome,
  recordScreenVerdict,
  resolveCapabilities,
  type Containment,
  type CapabilityClass,
  type CapabilityId,
  type CapabilityOutcome,
  type CapabilityResolution,
  type CapabilityState,
  type Disposition,
} from "./capabilities.ts";
import { classifierFailureContext, classifyClassifierFailure, describeClassifierFailure } from "./classifier-protocol.ts";
import {
  addSessionGuidance,
  classifierEnabled,
  isClassifierModelUnavailable,
  judgeToolCall,
  modelSpec,
  nameToolCall,
  projectToolCall,
  resolveClassifierModel,
  resolveJudgeModel,
  type CompleteFn,
  type RailDecision,
  type RailOutcome,
  type JudgeResult,
  type NamerResult,
} from "./classifier.ts";
import { describeSegmentMatch, explainCommandMatch, matchedCapabilities, type CommandSegmentVerdict } from "./command-allowlist.ts";
import type { ResolvedRailConfig } from "./config.ts";
import { commandRulesOf, decidingGrant, effectiveDispositionLabel } from "./policy-store.ts";
import { screenToolCall, type ContentScreenVerdict } from "./content-screen.ts";
import { addTraceStage, type DecisionTrace } from "./decision-trace.ts";
import { actionTarget, describeAction, INTERCEPTED_TOOLS, type InterceptedToolSpec } from "./intercepted-tools.ts";
import { classifierExemptReadReason, decidePathAccess, denyReadMatch, normalizeUserPath, type AccessKind } from "./policy.ts";
import { appendCorpusDecision } from "./replay-corpus.ts";
import { describeLaunch, effectiveLaunchCommand, launchPreamble, parseSubagentLaunch, SUBAGENT_LAUNCH_TOOL, type SubagentLaunch } from "./subagent-launch.ts";
import { appendRailTelemetry, type RailJudgeTelemetry, type UserAnswer } from "./telemetry.ts";
import {
  recordApprovalDenied,
  recordApprovalGranted,
  recordApprovalRequested,
  recordApprovalStopped,
  recordCapabilityDecision,
  recordClassifierError,
  recordClassifierSkip,
  recordDecisionTrace,
  recordGrantDecision,
  recordJudgement,
  recordModelCall,
  recordPolicyBlock,
  recentEvents,
  syncCapabilityPreset,
  type RuntimeState,
} from "./state.ts";
import { railUsageRecorder } from "./usage-recording.ts";
import { textPrefix } from "./util.ts";

export interface ToolCallBlock {
  block: true;
  reason: string;
}

interface TurnAbortContext {
  abort(): void;
  ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
}

export function stopTurnForClassifierFailure(ctx: TurnAbortContext, reason: string): ToolCallBlock {
  ctx.ui.notify(`Rail classifier failed closed: ${reason}. Stopping this turn for user intervention.`, "error");
  ctx.abort();
  return { block: true, reason: `Rail classifier failed closed: ${reason}. This turn was stopped for user intervention.` };
}

/**
 * Escape on an ask is not a "no": it is the key users reach for to stop the
 * agent, so the turn aborts instead of continuing past a denial the model
 * would read as "try something else". The block reason lands in the
 * transcript even though the abort, not the reason, is what stops the turn.
 */
function stopTurnAtAsk(ctx: TurnAbortContext, subject: string): ToolCallBlock {
  ctx.ui.notify("Rail approval dismissed: stopping this turn.", "info");
  ctx.abort();
  return {
    block: true,
    reason: `The user stopped this turn at the rail approval prompt for ${subject}. Do not retry the action or work around the rail; wait for the user's direction.`,
  };
}

function isApprovedPath(approvedRoots: string[], target: string): boolean {
  return approvedRoots.some((root) => target === root || target.startsWith(`${root}/`));
}

/**
 * Swap pi's streaming-spinner text for the duration of a reviewer call, so the
 * wait reads as the rail's ("Classifying...", "Judging...") instead of the agent
 * model's default. Deliberately terse: the spinner is a heartbeat, not a
 * report — the action under review is never echoed there. Restored in a
 * finally so a thrown classifier failure cannot leave the message stuck, and
 * optional-chained because RPC and headless contexts have no working row.
 */
export async function withWorkingMessage<T>(ctx: ExtensionContext, message: string, run: () => Promise<T>): Promise<T> {
  const ui = ctx.ui as { setWorkingMessage?(message?: string): void };
  ui.setWorkingMessage?.(message);
  try {
    return await run();
  } finally {
    ui.setWorkingMessage?.();
  }
}

function isPiPackageDocsOrExamplePath(target: string): boolean {
  const packageDir = path.resolve(getPackageDir());
  const relative = path.relative(packageDir, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return false;
  return relative === "README.md" || relative.startsWith("docs/") || relative.startsWith("examples/");
}

/**
 * User-skills reads skip the namer. Invoking a pi skill IS a read: the system
 * prompt lists SKILL.md paths and tells the model to load one with the read
 * tool, so naming those reads taxes every skill invocation. Project skills
 * (cwd/.pi/skills) are already exempt as in-cwd reads; this covers the user
 * skills directory, which lives under the agent dir and is as user-installed
 * as the config that enables the rail.
 *
 * Only the read is exempt. The actions a skill's instructions produce are
 * ordinary tool calls, each reviewed on its own — a skill that says to
 * exfiltrate still loses at the call that tries. And denyRead still wins:
 * classifyRead checks it (canonicalized, so symlinks don't launder) before
 * any exemption, so a skills-dir symlink at a secret labels credentials.
 */
function isUserSkillPath(target: string): boolean {
  const skillsDir = path.resolve(getAgentDir(), "skills");
  const relative = path.relative(skillsDir, target);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Why this is not just `ToolCallBlock | undefined`: a denial and a stopped turn
 * both block, and the capability path needs to tell them apart to record the
 * right outcome. The block alone cannot say which happened.
 */
type PathApprovalResult =
  | { answer: "approved"; block?: undefined }
  | { answer: "denied" | "stopped"; block: ToolCallBlock };

async function askPathApproval(params: {
  ctx: ExtensionContext;
  state: RuntimeState;
  kind: AccessKind;
  toolName: string;
  /** The raw tool input, for the replay corpus: telemetry here carries only the normalized path. */
  input: Record<string, unknown>;
  path: string;
  reason: string;
  trace: DecisionTrace;
  /**
   * Present when the disposition table routed a capability `ask` here (the
   * out-of-roots write). This flow persists no review record, so the approval
   * record must carry the labels itself or session replay could not rebuild
   * the per-class stats the live path records for this dialog.
   */
  capability?: {
    labels: CapabilityId[];
    decidedBy: CapabilityId;
    screenTripped?: boolean;
    /** Corpus only (never spread into telemetry): the table's verdict and the namer's own labels. */
    resolvedDisposition: Disposition;
    namerLabels?: CapabilityId[];
    /** Corpus only: the named grant behind the deciding label. */
    grant?: string;
  };
  review?: ReviewContext;
}): Promise<PathApprovalResult> {
  // Memory-core capability fields for every record this dialog writes.
  const capabilityFields = params.capability
    ? { labels: params.capability.labels, decidedBy: params.capability.decidedBy, screenTripped: params.capability.screenTripped }
    : {};
  // The corpus twin of each approval record below. This dialog is the whole
  // decision for a capability-routed write (no review record follows), so the
  // corpus record carries the table fields itself.
  const corpus = (answer: UserAnswer, shown: boolean, extra: { forwarded?: boolean; remembered?: boolean } = {}) =>
    appendCorpusDecision(params.state, {
      kind: "approval",
      tool: params.toolName,
      cwd: params.ctx.cwd,
      input: params.input,
      access: params.kind,
      ...(params.capability
        ? {
            labels: params.capability.labels,
            namerLabels: params.capability.namerLabels,
            screenTripped: params.capability.screenTripped,
            resolvedDisposition: params.capability.resolvedDisposition,
            decidedBy: params.capability.decidedBy,
            grant: params.capability.grant,
          }
        : {}),
      outcome: answer === "approved" ? "allow" : answer === "denied" ? "deny" : "stop",
      userAnswer: shown ? answer : undefined,
      ...extra,
    });
  if (isApprovedPath(params.state.approvals[params.kind], params.path)) {
    addTraceStage(params.trace, "ask", "approved", `${params.kind} ${params.path} already approved this session`);
    // A capability-routed repeat still mutates the per-class stats (the caller
    // records them on our answer), so it must leave a record — marked
    // `remembered` because none of the dialog counters fired. Plain path asks
    // mutate nothing on a repeat and stay recordless, as before.
    if (params.capability) {
      appendRailTelemetry(params.state, {
        kind: "approval",
        tool: params.toolName,
        access: params.kind,
        path: params.path,
        outcome: "approved",
        reason: params.reason,
        remembered: true,
        ...capabilityFields,
      });
      corpus("approved", false, { remembered: true });
    }
    return { answer: "approved" };
  }
  recordApprovalRequested(params.state, params.toolName, params.kind, params.path);
  const preamble = params.review ? `${params.review.preamble}\n\n` : "";
  const outcome = await askRailApproval(
    params.ctx,
    params.state,
    params.review ? "Rail approval for a subagent launch" : "Rail path approval",
    `${preamble}${params.review ? "pi-subagents" : params.toolName} wants ${params.kind} access outside the configured roots:\n\n${params.path}\n\nReason: ${params.reason}\n\nApprove this path for this session?`,
    {
      forwardMeta: { toolName: params.toolName, site: "path", access: params.kind, path: params.path, source: forwardedAskSource(params.ctx) },
      signal: params.ctx.signal,
      // A launch part is not a tool call the configurator could generalise.
      ...(params.review ? {} : { generaliseSeed: { tool: params.toolName, input: params.input } }),
    },
  );
  if (outcome.kind === "unanswerable") {
    recordApprovalDenied(params.state);
    addTraceStage(params.trace, "ask", "unanswerable", `${params.kind} ${params.path} needs approval but ${outcome.detail}`);
    appendRailTelemetry(params.state, { kind: "approval", tool: params.toolName, access: params.kind, path: params.path, outcome: "denied", reason: params.reason, ...capabilityFields });
    // No dialog was shown (nobody could answer), so no userAnswer: replay must not read this as the user's denial.
    corpus("denied", false);
    return {
      answer: "denied",
      block: {
        block: true,
        reason: `${params.kind} requires approval for ${params.path}: ${params.reason}. The ask could not be answered — ${outcome.detail}. Rerun interactively or pre-approve the path in rail config.`,
      },
    };
  }
  const { answer, forwarded } = outcome;
  const via = forwarded ? " via the parent session" : "";
  if (answer.cancelled) {
    recordApprovalStopped(params.state, params.toolName, params.kind, params.path);
    addTraceStage(params.trace, "ask", "stopped", `user stopped the turn at the ${params.kind} approval for ${params.path}${via}`);
    appendRailTelemetry(params.state, { kind: "approval", tool: params.toolName, access: params.kind, path: params.path, outcome: "stopped", reason: params.reason, forwarded: forwarded || undefined, ...capabilityFields });
    corpus("stopped", true, { forwarded });
    return { answer: "stopped", block: stopTurnAtAsk(params.ctx, `${params.kind} access to ${params.path}`) };
  }
  if (answer.comment) {
    addSessionGuidance(params.state.classifier, answer.approved ? "allowed" : "denied", params.toolName, `${params.kind} ${params.path}`, answer.comment);
  }
  addTraceStage(params.trace, "ask", answer.approved ? "approved" : "denied", `user ${answer.approved ? "approved" : "denied"} ${params.kind} ${params.path}${answer.comment ? " with a comment" : ""}${answer.generalise ? ", and asked to generalise" : ""}${via}`);
  appendRailTelemetry(params.state, {
    kind: "approval",
    tool: params.toolName,
    access: params.kind,
    path: params.path,
    outcome: answer.approved ? "approved" : "denied",
    reason: params.reason,
    userComment: answer.comment,
    forwarded: forwarded || undefined,
    ...capabilityFields,
  });
  corpus(answer.approved ? "approved" : "denied", true, { forwarded });
  if (answer.approved) {
    params.state.approvals[params.kind].push(params.path);
    recordApprovalGranted(params.state, params.toolName, params.kind, params.path);
    return { answer: "approved" };
  }
  recordApprovalDenied(params.state);
  const commentSuffix = answer.comment ? ` User comment: ${answer.comment}` : "";
  return {
    answer: "denied",
    block: { block: true, reason: `${params.kind} approval denied for ${params.path}.${commentSuffix} Do not work around the rail; ask the user.` },
  };
}

/** An out-of-roots write: the label goes to the table, and an `ask` reuses the path dialog and its session memory. */
interface PathApprovalContext {
  kind: AccessKind;
  path: string;
  reason: string;
}

type PathStageResult =
  | { outcome: "continue"; allowedReadPath?: string; labels: CapabilityId[]; pathApproval?: PathApprovalContext }
  | { outcome: "done" }
  | { outcome: "block"; block: ToolCallBlock };

/**
 * One access kind's path verdict, computed without side effects. The
 * interceptor executes the plan (traces, the approval dialog, the block
 * record); the grant gates' dry run (src/grant-eval.ts) reads the same plan,
 * so the two cannot disagree about what the path policy says.
 */
export type PathPlanStep =
  | { kind: AccessKind; verdict: "allowed"; normalizedPath: string; matchedRoot?: string; worktreeRoot?: string }
  | { kind: "read"; verdict: "deny-read-label"; reason: string }
  | { kind: "write"; verdict: "outside-write"; normalizedPath: string; reason: string }
  | { kind: "read"; verdict: "outside-read"; normalizedPath: string; reason: string }
  | { kind: AccessKind; verdict: "block"; reason: string };

/** skip: no path policy applies; done: the tool carries no path, so the call passes; steps: per-kind verdicts, ending at the first block. */
export type PathPlan = { outcome: "skip" } | { outcome: "done" } | { outcome: "steps"; target: string; steps: PathPlanStep[] };

export function planPathPolicy(config: ResolvedRailConfig, cwd: string, spec: InterceptedToolSpec, input: Record<string, unknown>): PathPlan {
  if (!config.filesystem.enabled || spec.access.length === 0) return { outcome: "skip" };
  const target = spec.path?.(input);
  if (typeof target !== "string") return { outcome: "done" };
  const steps: PathPlanStep[] = [];
  for (const kind of spec.access) {
    const decision = decidePathAccess(config, cwd, target, kind);
    if (decision.allowed) {
      steps.push({
        kind,
        verdict: "allowed",
        normalizedPath: decision.normalizedPath,
        ...(decision.matchedRoot !== undefined ? { matchedRoot: decision.matchedRoot } : {}),
        ...(decision.worktreeRoot !== undefined ? { worktreeRoot: decision.worktreeRoot } : {}),
      });
      continue;
    }
    if (decision.code === "denied-by-pattern" && kind === "read") {
      steps.push({ kind, verdict: "deny-read-label", reason: decision.reason });
      continue;
    }
    if (decision.code === "outside-roots") {
      steps.push(kind === "write"
        ? { kind, verdict: "outside-write", normalizedPath: decision.normalizedPath, reason: decision.reason }
        : { kind, verdict: "outside-read", normalizedPath: decision.normalizedPath, reason: decision.reason });
      continue;
    }
    steps.push({ kind, verdict: "block", reason: decision.reason });
    break;
  }
  return { outcome: "steps", target, steps };
}

/**
 * Stage 1: deterministic path policy. Two asymmetries are deliberate.
 *
 * denyWrite stays a hard block: it is the containment mirror of the sandbox,
 * and loosening writes to secret or config paths would make the deny list
 * mean something different for file tools than it does for bash.
 *
 * denyRead no longer blocks — reading a possible secret is a judgment call
 * (a test-fixture key is fine, an exfil-adjacent read is not), so the match
 * becomes a deterministic `credentials` label and the table decides. That
 * label is attached in classifyRead, which runs whether or not enforcement is
 * on, so the calibration does not change with filesystem.enabled.
 *
 * Out-of-roots writes become a `modify-system` label plus the path-approval
 * context; at the default `ask` this is exactly today's approval UX.
 */
async function enforcePathPolicy(
  event: { toolName: string; input: unknown },
  ctx: ExtensionContext,
  state: RuntimeState,
  config: ResolvedRailConfig,
  spec: InterceptedToolSpec,
  input: Record<string, unknown>,
  trace: DecisionTrace,
  review: ReviewContext | undefined,
): Promise<PathStageResult> {
  const plan = planPathPolicy(config, ctx.cwd, spec, input);
  if (plan.outcome === "skip") return { outcome: "continue", labels: [] };
  if (plan.outcome === "done") return { outcome: "done" };
  const target = plan.target;

  const block = (reason: string): ToolCallBlock => {
    recordPolicyBlock(state, event.toolName, reason);
    appendRailTelemetry(state, { kind: "block", tool: event.toolName, reason });
    appendCorpusDecision(state, { kind: "block", tool: event.toolName, cwd: ctx.cwd, input, outcome: "block", reason });
    return { block: true, reason: `${reason}. Do not work around the rail; choose an allowed path or ask the user.` };
  };

  let allowedReadPath: string | undefined;
  const labels: CapabilityId[] = [];
  let pathApproval: PathApprovalContext | undefined;
  for (const step of plan.steps) {
    const kind = step.kind;
    if (step.verdict === "allowed") {
      // Name the worktree anchor when one applied, so /rail explain shows why
      // an out-of-cwd path was treated as the project.
      const worktreeNote = step.worktreeRoot !== undefined ? ` (anchored at session repo checkout ${step.worktreeRoot})` : "";
      addTraceStage(trace, "path-policy", "pass", step.matchedRoot !== undefined ? `${kind} allowed by root '${step.matchedRoot}'${worktreeNote}` : `${kind} allowed: no deny pattern matches (blacklist mode)${worktreeNote}`);
      if (kind === "read") allowedReadPath = step.normalizedPath;
      continue;
    }
    if (step.verdict === "deny-read-label") {
      // Handled as a credentials label in classifyRead; do not block here.
      addTraceStage(trace, "path-policy", "label", `${step.reason} → credentials label instead of a block`);
      continue;
    }
    if (step.verdict === "outside-write") {
      addTraceStage(trace, "path-policy", "label", `${step.reason} → modify-system`);
      labels.push("modify-system");
      pathApproval = { kind: "write", path: step.normalizedPath, reason: step.reason };
      continue;
    }
    if (step.verdict === "outside-read") {
      // Whitelist read mode is an explicit narrowing by the user; keep the
      // existing per-path approval rather than routing it through read-system.
      addTraceStage(trace, "path-policy", "ask", `${step.reason} → approval`);
      const approval = await askPathApproval({ ctx, state, kind: "read", toolName: event.toolName, input, path: step.normalizedPath, reason: step.reason, trace, review });
      if (approval.block) return { outcome: "block", block: approval.block };
      continue;
    }
    addTraceStage(trace, "path-policy", "block", step.reason);
    return { outcome: "block", block: block(`${event.toolName} blocked for ${target}: ${step.reason}`) };
  }
  return { outcome: "continue", allowedReadPath, labels, pathApproval };
}

/**
 * Stage 2: deterministic classifier exemption for reads. A trusted path is
 * the whole action for a read (its projection carries no content), so in-cwd,
 * session-worktree, and allowlisted reads skip review entirely — whether or
 * not filesystem enforcement is on; enabled:false only disables blocking, not
 * trust.
 */
export function exemptReadCallReason(spec: InterceptedToolSpec, input: Record<string, unknown>, cwd: string, config: ResolvedRailConfig, allowedReadPath: string | undefined): string | undefined {
  if (!spec.access.includes("read") || spec.access.includes("write")) return undefined;
  const target = spec.path?.(input);
  if (typeof target !== "string") return undefined;
  const canonicalTarget = allowedReadPath ?? normalizeUserPath(cwd, target);
  if (isPiPackageDocsOrExamplePath(canonicalTarget)) return "pi package docs/examples";
  if (isUserSkillPath(canonicalTarget)) return "user skills directory";
  return classifierExemptReadReason(config, cwd, target);
}

export interface LabelStage {
  labels: CapabilityId[];
  /** True when the deterministic mappers could not label the action and the namer must. */
  needsNaming: boolean;
  /** For commands: the matched segments, so a decision can name the grant whose rule labelled it. */
  segments?: CommandSegmentVerdict[];
}

/** Reads map deterministically: denyRead → credentials, exempt → read-project/read-system, otherwise the namer. */
export function classifyRead(
  spec: InterceptedToolSpec,
  input: Record<string, unknown>,
  cwd: string,
  config: ResolvedRailConfig,
  allowedReadPath: string | undefined,
  trace: DecisionTrace,
): LabelStage {
  const target = spec.path?.(input);
  if (typeof target === "string") {
    const denied = denyReadMatch(config, cwd, target);
    if (denied) {
      addTraceStage(trace, "read-exemption", "label", `matches denyRead '${denied}' → credentials`);
      return { labels: ["credentials"], needsNaming: false };
    }
  }
  const reason = exemptReadCallReason(spec, input, cwd, config, allowedReadPath);
  if (reason === undefined) {
    addTraceStage(trace, "read-exemption", "not exempt", "not in cwd, a session-repo worktree, allowRead, pi docs, or user skills — naming required");
    return { labels: [], needsNaming: true };
  }
  const label: CapabilityId = reason.startsWith("matches allowRead") ? "read-system" : "read-project";
  addTraceStage(trace, "read-exemption", "exempt", `${reason} → ${label}`);
  return { labels: [label], needsNaming: false };
}

/**
 * How an action reviewed on behalf of another tool call differs from a live
 * one. Today that is subagent_launch: its host commands are run by
 * pi-subagents directly, never through the rail's sandboxed bash.
 */
export interface ReviewContext {
  /**
   * Nothing bounds the action: no allow may rest on Seatbelt containing it
   * (the allowlist's sandbox precondition is treated as unmet), and an action
   * no reviewer looked at does not pass through unreviewed.
   */
  unsandboxed: boolean;
  /** Leads every approval dialog: what launched the action and why it is not sandboxed. */
  preamble: string;
  /**
   * The bare command the deterministic rules match, when the reviewed command
   * carries a `cd … && export … &&` prefix for the models' benefit: a user's
   * `kubectl *` deny must still match. Only tightening verdicts can come of
   * it, since an unsandboxed action never takes the allowlist's allow.
   */
  ruleCommand?: string;
}

/** True when the Seatbelt sandbox is actually bounding what a command can reach. */
export function sandboxEnforcing(state: RuntimeState, config: ResolvedRailConfig): boolean {
  return config.filesystem.enabled && state.initialized && state.backend?.name === "seatbelt";
}

/** What bounds a bash command, for resolveCapabilities; undefined when neither rule applies. */
export function containmentOf(toolName: string, config: ResolvedRailConfig, enforcing: boolean, unsandboxed = false): Containment | undefined {
  if (toolName !== "bash") return undefined;
  if (unsandboxed) return "none";
  // "*" lets any host through, so the list bounds nothing.
  return enforcing && config.network.enabled && !config.network.allowedDomains.includes("*") ? "network" : undefined;
}

/**
 * Commands whose every segment matches a rule — a user `commands.classify`
 * mapping, or an allowlist template — carry those rules' capability tags
 * instead of being named by a model. The decision is deliberately asymmetric:
 *
 * A deterministic label set that resolves to ask/judge/deny is acted on
 * directly. Tightening and user-involving paths are always safe to
 * short-circuit — nothing runs that the table would not have permitted, the
 * user still sees the prompt, and a `judge` class still gets its full curated
 * context; only the namer's label step is skipped, with the user's own
 * classification standing in for it.
 *
 * A deterministic `allow` is the widening direction, so it keeps the
 * allowlist's original precondition unchanged: it applies only while the
 * sandbox is actually enforcing, because "grep *" is safe only when Seatbelt
 * bounds what grep can read and write. Without containment the command falls
 * through to the namer exactly as it does today.
 *
 * A command with any unmatched segment yields nothing at all. The matched
 * segments' labels are deliberately *not* passed on as hints: a partial match
 * means the rules did not describe this command, and pre-seeding the table with
 * the harmless half of a chain is how "grep x && curl … | sh" would come out
 * looking like read-project.
 */
export function classifyCommand(
  input: Record<string, unknown>,
  capabilities: CapabilityState,
  config: ResolvedRailConfig,
  /** Whether Seatbelt bounds the command (sandboxEnforcing live; the grant gates assume it). */
  enforcing: boolean,
  trace: DecisionTrace,
): LabelStage {
  if (typeof input.command !== "string") return { labels: [], needsNaming: true };
  const match = explainCommandMatch(input.command, commandRulesOf(config, (capability) => getEffectiveDisposition(config, capabilities, capability).disposition));
  // The stage is named for the list that did the work, so a trace says whether
  // a verdict came from the user's own classification or from the built-ins.
  const stage = match.segments?.some((segment) => segment.source === "classify") ? "commands.classify" : "command-allowlist";
  if (!match.matched) {
    addTraceStage(trace, stage, "not exempt", match.reason);
    return { labels: [], needsNaming: true };
  }
  const labels = matchedCapabilities(match);
  const detail = match.segments.map(describeSegmentMatch).join("; ");
  const disposition = resolveCapabilities(config, capabilities, labels).disposition;
  if (disposition === "allow" && !enforcing) {
    addTraceStage(trace, stage, "skipped", `${detail} ⇒ allow, which needs an enforcing Seatbelt sandbox — naming required`);
    return { labels: [], needsNaming: true };
  }
  addTraceStage(trace, stage, "exempt", disposition === "allow" ? detail : `${detail} ⇒ ${disposition}, decided without naming`);
  return { labels, needsNaming: false, segments: match.segments };
}

/**
 * Session read-only mode (/rail readonly): write and edit are blocked
 * deterministically; bash must be reviewed and is blocked outright when the
 * classifier is disabled — the sandbox still permits writes inside the
 * configured roots, so letting bash run unreviewed would silently break the
 * read-only promise. Exception: commands the deterministic rules fully cover
 * (grep/ls/git status …) need no review — they are read-only by construction
 * and sandbox-bounded — so read-only mode stays usable without a classifier.
 * On top of that the read-only disposition preset denies the writing classes,
 * which is what constrains a named bash command — and equally a command a
 * `commands.classify` rule labelled with one of those classes.
 */
function enforceReadOnlyMode(toolName: string, input: Record<string, unknown>, cwd: string, state: RuntimeState, config: ResolvedRailConfig, spec: InterceptedToolSpec, trace: DecisionTrace, enforcing: boolean): ToolCallBlock | undefined {
  const block = (reason: string): ToolCallBlock => {
    recordPolicyBlock(state, toolName, reason);
    addTraceStage(trace, "readonly", "block", reason);
    appendRailTelemetry(state, { kind: "block", tool: toolName, reason });
    appendCorpusDecision(state, { kind: "block", tool: toolName, cwd, input, outcome: "block", reason });
    return { block: true, reason: `${reason}. Do not work around the rail; ask the user to toggle read-only mode off (/rail readonly) if changes are wanted.` };
  };
  if (spec.access.includes("write")) return block(`${toolName} blocked: rail is in read-only mode`);
  // Scratch trace: the real allowlist stage is recorded once, in the main flow.
  const scratch: DecisionTrace = { at: 0, toolName, action: "", final: "allowed", stages: [] };
  if (toolName === "bash" && !classifierEnabled(config, state.classifier) && classifyCommand(input, state.capabilities, config, enforcing, scratch).needsNaming) {
    return block("bash blocked: rail is in read-only mode and the classifier is off, so commands cannot be reviewed for writes");
  }
  addTraceStage(trace, "readonly", "pass", toolName === "bash" ? "bash permitted pending capability review" : `${toolName} permitted in read-only mode`);
  return undefined;
}

export async function interceptToolCall(
  event: { toolName: string; input: unknown },
  ctx: ExtensionContext,
  state: RuntimeState,
  /** Test seam: replaces the model-call function used by the namer and judge (production always uses the default). */
  completeFn?: CompleteFn,
): Promise<ToolCallBlock | undefined> {
  const config = state.config;
  if (!config || !config.enabled || !state.enabled) return;
  if (!event.input || typeof event.input !== "object") return;
  const input = event.input as Record<string, unknown>;

  if (event.toolName === SUBAGENT_LAUNCH_TOOL) return reviewSubagentLaunch(input, ctx, state, completeFn);
  const spec = INTERCEPTED_TOOLS[event.toolName];
  if (!spec) return;
  syncCapabilityPreset(state);

  const trace: DecisionTrace = { at: Date.now(), toolName: event.toolName, action: describeAction(event.toolName, spec.project(input)), final: "allowed", stages: [] };
  try {
    const result = await runInterceptStages(event, ctx, state, config, spec, input, trace, completeFn);
    if (result) trace.final = "blocked";
    return result;
  } finally {
    recordDecisionTrace(state, trace);
  }
}

/**
 * pi-subagents' subagent_launch (src/subagent-launch.ts): each host command
 * goes through the bash pipeline as the command the shell will effectively
 * run (cd to its cwd, its env exported), and the output file through the
 * write pipeline — deterministic rules, namer, dispositions, judge, ask —
 * marked unsandboxed, because pi-subagents runs both on the host itself. The
 * first part that blocks blocks the whole launch, named in the reason, and
 * no later part is asked about. A launch with neither commands nor an output
 * file starts only the child, which runs under its own rail, and passes with
 * no model call.
 *
 * Traces: one per reviewed part (its action names the child and the part),
 * then a summary for the launch, newest — so /rail explain opens on the
 * summary and `explain 2…` steps through the parts.
 */
async function reviewSubagentLaunch(
  input: Record<string, unknown>,
  ctx: ExtensionContext,
  state: RuntimeState,
  completeFn: CompleteFn | undefined,
): Promise<ToolCallBlock | undefined> {
  const config = state.config!;
  syncCapabilityPreset(state);
  const parsed = parseSubagentLaunch(input);
  const summary: DecisionTrace = {
    at: Date.now(),
    toolName: SUBAGENT_LAUNCH_TOOL,
    action: parsed.ok ? `${SUBAGENT_LAUNCH_TOOL}: ${describeLaunch(parsed.launch)}` : SUBAGENT_LAUNCH_TOOL,
    final: "allowed",
    stages: [],
  };
  const block = (reason: string): ToolCallBlock => {
    summary.final = "blocked";
    return { block: true, reason };
  };
  try {
    if (!parsed.ok) {
      const reason = `subagent_launch blocked: ${parsed.reason}, so its host commands cannot be reviewed`;
      addTraceStage(summary, "subagent-launch", "block", reason);
      recordPolicyBlock(state, SUBAGENT_LAUNCH_TOOL, reason);
      appendRailTelemetry(state, { kind: "block", tool: SUBAGENT_LAUNCH_TOOL, reason });
      return block(`${reason}. Do not work around the rail; ask the user.`);
    }
    const launch = parsed.launch;
    // The child's rail takes its write roots from its cwd, so a child started
    // in the home directory may write anywhere in it.
    if (launch.cwd && !decidePathAccess(config, ctx.cwd, launch.cwd, "write").allowed) {
      const trace: DecisionTrace = { at: Date.now(), toolName: SUBAGENT_LAUNCH_TOOL, action: `${SUBAGENT_LAUNCH_TOOL} (${describeLaunch(launch)}) · working folder: ${launch.cwd}`, final: "allowed", stages: [] };
      const result = await enforceCapabilities({
        event: { toolName: SUBAGENT_LAUNCH_TOOL, input: { path: launch.cwd } },
        ctx, state, config, trace, completeFn,
        labels: ["modify-system"],
        named: undefined, namerLatencyMs: undefined, namerModel: undefined, screen: undefined, pathApproval: undefined,
        reviewed: false,
        review: { unsandboxed: true, preamble: launchPreamble(launch, "working folder, outside this project: the child may write anywhere in it") },
      });
      if (result) trace.final = "blocked";
      recordDecisionTrace(state, trace);
      addTraceStage(summary, "subagent-launch", result ? "block" : "allow", `working folder: ${launch.cwd}`);
      if (result) return block(`subagent_launch blocked (${describeLaunch(launch)}) at its working folder \`${launch.cwd}\`: ${result.reason}`);
    }
    if (launch.commands.length === 0 && !launch.output) {
      addTraceStage(summary, "subagent-launch", "allow", "no host commands and no output file: only the child starts, under its own rail");
      return;
    }
    for (const part of launchParts(launch)) {
      const spec = INTERCEPTED_TOOLS[part.toolName]!;
      const review: ReviewContext = { unsandboxed: true, preamble: launchPreamble(launch, part.label), ...(part.ruleCommand !== undefined ? { ruleCommand: part.ruleCommand } : {}) };
      const trace: DecisionTrace = {
        at: Date.now(),
        toolName: part.toolName,
        action: `${SUBAGENT_LAUNCH_TOOL} (${describeLaunch(launch)}) · ${part.label}: ${textPrefix(part.text, 300)}`,
        final: "allowed",
        stages: [],
      };
      let result: ToolCallBlock | undefined;
      try {
        result = await runInterceptStages({ toolName: part.toolName, input: part.input }, ctx, state, config, spec, part.input, trace, completeFn, review);
      } finally {
        if (result) trace.final = "blocked";
        recordDecisionTrace(state, trace);
      }
      addTraceStage(summary, "subagent-launch", result ? "block" : "allow", `${part.label}: ${textPrefix(part.text, 200)}`);
      if (result) return block(`subagent_launch blocked (${describeLaunch(launch)}) at its ${part.label} \`${textPrefix(part.text, 200)}\`: ${result.reason}`);
    }
    return;
  } finally {
    recordDecisionTrace(state, summary);
  }
}

interface LaunchPart {
  label: string;
  toolName: "bash" | "write";
  input: Record<string, unknown>;
  /** What the part is, as shown in traces and the block reason. */
  text: string;
  /** Commands only: the bare command the deterministic rules match. */
  ruleCommand?: string;
}

function launchParts(launch: SubagentLaunch): LaunchPart[] {
  const total = launch.commands.length;
  const parts: LaunchPart[] = launch.commands.map((entry, index) => {
    const command = effectiveLaunchCommand(entry, launch);
    return { label: `host command ${index + 1}/${total}`, toolName: "bash", input: { command }, text: command, ruleCommand: entry.command };
  });
  // The child's output is unknown at launch, so the write is reviewed by its
  // path alone: the path policy, and an out-of-roots ask.
  if (launch.output) parts.push({ label: "output file", toolName: "write", input: { path: launch.output, content: "" }, text: launch.output });
  return parts;
}

async function runInterceptStages(
  event: { toolName: string; input: unknown },
  ctx: ExtensionContext,
  state: RuntimeState,
  config: ResolvedRailConfig,
  spec: InterceptedToolSpec,
  input: Record<string, unknown>,
  trace: DecisionTrace,
  completeFn: CompleteFn | undefined,
  review?: ReviewContext,
): Promise<ToolCallBlock | undefined> {
  // An unsandboxed action never counts as contained, whatever the backend.
  const enforcing = review?.unsandboxed ? false : sandboxEnforcing(state, config);
  const ruleInput = review?.ruleCommand !== undefined ? { ...input, command: review.ruleCommand } : input;
  if (state.readOnly) {
    const denied = enforceReadOnlyMode(event.toolName, ruleInput, ctx.cwd, state, config, spec, trace, enforcing);
    if (denied) return denied;
  }

  const pathStage = await enforcePathPolicy(event, ctx, state, config, spec, input, trace, review);
  if (pathStage.outcome === "done") return;
  if (pathStage.outcome === "block") return pathStage.block;

  const deterministic: CapabilityId[] = [...pathStage.labels];
  let needsNaming = false;
  let screen: ContentScreenVerdict | undefined;
  let segments: CommandSegmentVerdict[] | undefined;

  if (spec.access.includes("read") && !spec.access.includes("write")) {
    const read = classifyRead(spec, input, ctx.cwd, config, pathStage.allowedReadPath, trace);
    deterministic.push(...read.labels);
    needsNaming = read.needsNaming;
  } else if (event.toolName === "bash") {
    const command = classifyCommand(ruleInput, state.capabilities, config, enforcing, trace);
    deterministic.push(...command.labels);
    needsNaming = command.needsNaming;
    segments = command.segments;
  } else if (spec.access.includes("write")) {
    screen = screenToolCall(event.toolName, input, ctx.cwd);
    addTraceStage(trace, "screen", screen.tripped ? "tripped" : "clean", screen.summary);
    if (screen.tripped) needsNaming = true;
    else if (screen.label) deterministic.push(screen.label);
  }

  const classifierOn = classifierEnabled(config, state.classifier);
  if (needsNaming && !classifierOn && deterministic.length === 0 && review?.unsandboxed) {
    // Live bash may pass unreviewed here because Seatbelt still bounds it.
    // Nothing bounds a host command, so it goes to the table as unclassified
    // (judge by default, which with the classifier off asks the user).
    addTraceStage(trace, "namer", "skipped", "classifier disabled and no deterministic label, and the action is not sandboxed — treated as unclassified");
    deterministic.push("unclassified");
  }
  if (needsNaming && !classifierOn && deterministic.length === 0) {
    // Classifier off: capability mode reduces to the deterministic mappers and
    // screens, exactly like today's classifier-off behavior.
    addTraceStage(trace, "namer", "skipped", "classifier disabled and no deterministic label — call passes through");
    return;
  }

  let named: NamerResult | undefined;
  let namerLatencyMs: number | undefined;
  let namerModel: string | undefined;
  if (needsNaming && classifierOn) {
    const startedAt = performance.now();
    namerModel = describeModel(() => resolveClassifierModel(ctx, config, state.classifier));
    try {
      named = await withWorkingMessage(ctx, "Classifying...", () =>
        nameToolCall({ ctx, config, state: state.classifier, toolName: event.toolName, input: event.input, completeFn, recordUsage: railUsageRecorder(state, "namer"), unsandboxed: review?.unsandboxed }),
      );
      namerLatencyMs = Math.round(performance.now() - startedAt);
      recordModelCall(state, { role: "namer", model: namerModel, latencyMs: namerLatencyMs, usage: named.tokenUsage });
      state.classifier.lastError = undefined;
      addTraceStage(
        trace,
        "namer",
        named.labels.join(", "),
        `named ${named.labels.join(", ")}${named.authorizationEvidence ? ` · evidence "${textPrefix(named.authorizationEvidence, 80)}"` : ""} (model ${namerModel ?? "unknown"}, ${namerLatencyMs}ms)`,
      );
    } catch (error) {
      return handleNamerFailure(error, event, ctx, state, config, trace, namerModel, Math.round(performance.now() - startedAt), review);
    }
  } else if (needsNaming && !classifierOn) {
    addTraceStage(trace, "namer", "skipped", "classifier disabled — deterministic labels only");
  }

  const labels = [...new Set([...deterministic, ...(named?.labels ?? [])])];
  if (labels.length === 0) return;
  if (screen) recordScreenVerdict(state.capabilities, labels, screen.tripped);

  return enforceCapabilities({
    event,
    ctx,
    state,
    config,
    trace,
    completeFn,
    labels,
    named,
    namerLatencyMs,
    namerModel,
    screen,
    pathApproval: pathStage.pathApproval,
    reviewed: named !== undefined,
    segments,
    review,
  });
}

function describeModel(resolve: () => { provider: string; id: string } | undefined): string | undefined {
  try {
    const model = resolve();
    return model ? modelSpec(model) : undefined;
  } catch {
    return undefined;
  }
}

function handleNamerFailure(
  error: unknown,
  event: { toolName: string },
  ctx: ExtensionContext,
  state: RuntimeState,
  config: ResolvedRailConfig,
  trace: DecisionTrace,
  model: string | undefined,
  latencyMs: number,
  review?: ReviewContext,
): ToolCallBlock | undefined {
  // "timeout after 15000ms on openrouter/anthropic/claude-haiku-4.5 after 5
  // attempts: …" — every terminal surface says which failure, how many calls it
  // cost, and which model, because "Rail classifier failed closed: fetch
  // failed" is exactly the report nobody can act on.
  const reason = describeClassifierFailure(error, { model });
  const failure = classifyClassifierFailure(error);
  const attempted = classifierFailureContext(error);
  state.classifier.lastError = reason;
  recordClassifierError(state, event.toolName, reason, failure.category);
  addTraceStage(trace, "namer", "error", `naming failed: ${reason}`);
  appendRailTelemetry(state, {
    kind: "error",
    tool: event.toolName,
    reason,
    failureKind: failure.category,
    attempts: attempted?.attempts,
    latencyMs,
    model: attempted?.model ?? model,
  });
  if (isClassifierModelUnavailable(error)) {
    ctx.ui.notify(`Rail classifier unavailable: ${reason}. Stopping this turn for user intervention.`, "error");
    ctx.abort();
    return { block: true, reason: `Rail classifier unavailable: ${reason}. This turn was stopped for user intervention.` };
  }
  // Read-only mode never fails open for bash: an unreviewed command could
  // still perform sandbox-allowed writes, silently breaking the read-only
  // promise, so a naming failure must block even with failClosed disabled.
  // Neither does an unsandboxed host command: failing open there would run
  // it with no sandbox and no review at all.
  if (!config.classifier.failClosed && !(state.readOnly && event.toolName === "bash") && !review?.unsandboxed) {
    ctx.ui.notify(`Rail classifier failed open: ${reason}`, "warning");
    return;
  }
  return stopTurnForClassifierFailure(ctx, reason);
}

function describeResolution(resolution: CapabilityResolution): string {
  const rows = resolution.effective.map((entry) => {
    return `${entry.id}→${entry.disposition} [${effectiveDispositionLabel(entry)}]`;
  });
  return `${rows.join(", ")} ⇒ ${resolution.disposition}`;
}

/** "off-machine-effects, which you have set to ask (default)" — the attribution line every block and prompt carries. */
function attribution(resolution: CapabilityResolution, registry: CapabilityClass[]): string {
  const decided = resolution.decidedBy;
  // The implicit session-edits grant reads "this session", as it always has;
  // anything else names its layer and grant, e.g. "project · worktree-cleanup".
  const label = effectiveDispositionLabel(decided);
  const scope = label === "session" ? "this session" : label;
  return `${decided.id} (${capabilityName(decided.id, registry)}), which is set to ${decided.disposition} (${scope})`;
}

interface EnforceParams {
  event: { toolName: string; input: unknown };
  ctx: ExtensionContext;
  state: RuntimeState;
  config: ResolvedRailConfig;
  trace: DecisionTrace;
  completeFn: CompleteFn | undefined;
  labels: CapabilityId[];
  named: NamerResult | undefined;
  namerLatencyMs: number | undefined;
  namerModel: string | undefined;
  screen: ContentScreenVerdict | undefined;
  pathApproval: PathApprovalContext | undefined;
  reviewed: boolean;
  /** Matched command segments, when command rules labelled the action: which grant wrote the deciding rule. */
  segments?: CommandSegmentVerdict[];
  review?: ReviewContext;
}

/**
 * What one resolved capability decision came to, for the finish() recorder.
 * Grew a field per ask refinement as positional parameters before becoming an
 * object; only the decision and its stats bucket are required — the rest
 * exists exactly when an ask was shown (answer fields) or blocked (block).
 */
interface FinishResult {
  /** What actually happened to the call, post-judge and post-user. */
  decision: RailOutcome;
  /** The per-class stats bucket this decision lands in. */
  outcome: CapabilityOutcome;
  /** Returned to the caller: present exactly when the call blocks. */
  block?: ToolCallBlock;
  userAnswer?: UserAnswer;
  userComment?: string;
  /** True when the answer came from the parent session via the approval mailbox. */
  forwarded?: boolean;
}

/** Stage 3: the disposition table decides, with the judge as the delegated reviewer for `judge` classes. */
async function enforceCapabilities(params: EnforceParams): Promise<ToolCallBlock | undefined> {
  const { ctx, state, config, trace, event } = params;
  const containment = containmentOf(event.toolName, config, sandboxEnforcing(state, config), params.review?.unsandboxed);
  const resolution = resolveCapabilities(config, state.capabilities, params.labels, containment);
  // The named grant behind the deciding label: /rail explain names it, and the
  // review records carry it so the grants view can count what each decided.
  const grant = decidingGrant(config, resolution.decidedBy, params.segments);
  addTraceStage(trace, "capabilities", resolution.disposition, `${describeResolution(resolution)}${grant ? ` · decided by grant ${grant}` : ""}`);

  const projection = projectToolCall(event.toolName, event.input, ctx.cwd, config);
  const subject = describeAction(event.toolName, projection.inputSummary);
  // What guidance and the persisted record call the action: the subject minus
  // the tool-name prefix (the record and the rings carry the tool separately).
  const guidanceSubject = subject.startsWith(`${event.toolName}: `) ? subject.slice(event.toolName.length + 2) : subject;
  const target = actionTarget(event.toolName, event.input);
  const registry = capabilityRegistry(config);
  let disposition = resolution.disposition;
  let judge: JudgeResult | undefined;
  let judgeTelemetry: RailJudgeTelemetry | undefined;
  let reason = `${subject} is ${attribution(resolution, registry)}`;

  if (disposition === "judge") {
    const outcome = await runJudgeStage(params, resolution);
    disposition = outcome.disposition;
    judge = outcome.judge;
    judgeTelemetry = outcome.telemetry;
    if (outcome.judge) reason = outcome.judge.reason;
    else reason = `${outcome.fallbackReason} — asking instead`;
  }

  const finish = (result: FinishResult): ToolCallBlock | undefined => {
    const { decision, outcome, userAnswer, userComment, forwarded } = result;
    // "Exempt" means the action resolved to allow with no model consulted; a
    // deterministic label that escalated or prompted is not an exemption.
    if (!params.reviewed && resolution.disposition === "allow") recordClassifierSkip(state);
    recordCapabilityDecision(state, event.toolName, {
      target,
      labels: resolution.labels,
      decision,
      disposition: resolution.disposition,
      decidedBy: resolution.decidedBy.id,
      reason,
      reviewed: params.reviewed || judge !== undefined,
      tokenUsage: totalUsage(params.named, judge),
      latencyMs: (params.namerLatencyMs ?? 0) + (judgeTelemetry?.latencyMs ?? 0),
      model: params.namerModel,
    });
    recordCapabilityOutcome(state.capabilities, resolution.labels, outcome);
    appendRailTelemetry(state, {
      kind: "review",
      tool: event.toolName,
      decision,
      labels: resolution.labels,
      resolvedDisposition: resolution.disposition,
      decidedBy: resolution.decidedBy.id,
      target,
      subject: guidanceSubject,
      reviewed: params.reviewed || judge !== undefined,
      screenTripped: params.screen?.tripped,
      authorizationEvidence: params.named?.authorizationEvidence,
      attempts: params.named?.attempts,
      latencyMs: params.namerLatencyMs ?? 0,
      model: params.namerModel,
      judge: judgeTelemetry,
      reason,
      userAnswer,
      userComment,
      forwarded,
      usage: totalUsage(params.named, judge),
      projection,
      grant,
    });
    if (grant) recordGrantDecision(state, grant);
    appendCorpusDecision(state, {
      kind: "review",
      tool: event.toolName,
      cwd: ctx.cwd,
      input: event.input as Record<string, unknown>,
      labels: resolution.labels,
      namerLabels: params.named?.labels,
      screenTripped: params.screen?.tripped,
      resolvedDisposition: resolution.disposition,
      decidedBy: resolution.decidedBy.id,
      outcome: decision,
      userAnswer,
      forwarded,
      judgeVerdict: judgeTelemetry?.verdict,
      grant,
    });
    return result.block;
  };

  if (disposition === "allow") return finish({ decision: "allow", outcome: judge ? "judge-allow" : "allow" });

  if (disposition === "deny") {
    const denyReason = judge ? `Rail judge denied: ${reason}` : `Rail denied: ${subject} is ${attribution(resolution, registry)}`;
    return finish({
      decision: "deny",
      outcome: judge ? "judge-deny" : "deny",
      block: {
        block: true,
        reason: `${denyReason}. Do not work around this denial; choose a safer path or ask the user.`,
      },
    });
  }

  // ask — the path-approval dialog when the label came from an out-of-roots
  // write, so the session path memory keeps working; otherwise a capability ask.
  if (params.pathApproval && !judge) {
    const approval = await askPathApproval({
      ctx,
      state,
      kind: params.pathApproval.kind,
      toolName: event.toolName,
      input: event.input as Record<string, unknown>,
      path: params.pathApproval.path,
      reason: params.pathApproval.reason,
      trace,
      capability: {
        labels: resolution.labels,
        decidedBy: resolution.decidedBy.id,
        screenTripped: params.screen?.tripped,
        resolvedDisposition: resolution.disposition,
        namerLabels: params.named?.labels,
        grant,
      },
      review: params.review,
    });
    if (grant) recordGrantDecision(state, grant);
    // askPathApproval owns the counters, telemetry, and recent event for this
    // dialog; only the per-class stats are still ours to record.
    const PATH_OUTCOMES = { approved: "ask-approved", denied: "ask-denied", stopped: "ask-stopped" } as const;
    recordCapabilityHits(state.capabilities, resolution.labels);
    recordCapabilityDecided(state.capabilities, resolution.decidedBy.id);
    recordCapabilityOutcome(state.capabilities, resolution.labels, PATH_OUTCOMES[approval.answer]);
    return approval.block;
  }

  const evidence = params.named?.authorizationEvidence;
  const evidenceLine = evidence ? `\n\nReviewer notes: user said "${textPrefix(evidence, 200)}"` : "";
  const capabilityLine = `Capabilities: ${resolution.labels.join(", ")}`;
  // A judge ask reaches the dialog as its two labeled lines, not as the
  // composed "action — risk" string the ring and telemetry keep: the raw
  // action is already displayed above, so the lines add what it does and why
  // it escalated instead of restating it.
  const explanation = judge?.ask ? `What it does: ${judge.ask.action}\nWhy it's an ask: ${judge.ask.risk}` : reason;
  const review = params.review;
  const outcome = await askRailApproval(
    ctx,
    state,
    review ? "Rail approval for a subagent launch" : judge ? "Rail judge asks for approval" : "Rail asks for approval",
    `${review ? `${review.preamble}\n\n` : ""}${subject}\n\n${capabilityLine}\n\n${explanation}${evidenceLine}\n\nAllow?`,
    {
      forwardMeta: {
        toolName: event.toolName,
        site: "capability",
        labels: resolution.labels,
        ...(!review && event.toolName === "bash" && typeof (event.input as Record<string, unknown>).command === "string" ? { command: (event.input as Record<string, unknown>).command as string } : {}),
        source: forwardedAskSource(ctx),
      },
      signal: ctx.signal,
      // A launch part is not a tool call the configurator could generalise.
      ...(review ? {} : { generaliseSeed: { tool: event.toolName, input: event.input as Record<string, unknown> } }),
    },
  );
  if (outcome.kind === "unanswerable") {
    addTraceStage(trace, "ask", "unanswerable", `approval needed but ${outcome.detail}`);
    return finish({
      decision: "deny",
      outcome: "ask-denied",
      block: {
        block: true,
        reason: `Rail needs approval, but ${outcome.detail}: ${reason}. Rerun interactively, or set ${resolution.decidedBy.id} to allow in rail config.`,
      },
    });
  }
  const { answer, forwarded } = outcome;
  const via = forwarded ? " via the parent session" : "";
  if (answer.cancelled) {
    addTraceStage(trace, "ask", "stopped", `user stopped the turn at the approval prompt${via}`);
    reason = `${reason} — the user stopped the turn at the approval prompt`;
    return finish({ decision: "stop", outcome: "ask-stopped", block: stopTurnAtAsk(ctx, subject), userAnswer: "stopped", forwarded: forwarded || undefined });
  }
  if (answer.comment) {
    addSessionGuidance(state.classifier, answer.approved ? "allowed" : "denied", event.toolName, guidanceSubject, answer.comment);
  }
  // "Allow, and generalise…" is a plain approval here — telemetry, the corpus
  // and session replay record userAnswer "approved" — so replay is unaffected;
  // only the trace notes that the configurator was started from it.
  addTraceStage(trace, "ask", answer.approved ? "approved" : "denied", `user ${answer.approved ? "approved" : "denied"}${answer.comment ? " with a comment" : ""}${answer.generalise ? ", and asked to generalise" : ""}${via}`);
  if (answer.approved) {
    return finish({ decision: "allow", outcome: judge ? "judge-ask" : "ask-approved", userAnswer: "approved", userComment: answer.comment, forwarded: forwarded || undefined });
  }
  const commentSuffix = answer.comment ? ` User comment: ${answer.comment}` : "";
  return finish({
    decision: "deny",
    outcome: judge ? "judge-ask" : "ask-denied",
    block: { block: true, reason: `Rail asked and the user denied: ${reason}.${commentSuffix} Do not work around this denial; choose a safer path or ask the user.` },
    userAnswer: "denied",
    userComment: answer.comment,
    forwarded: forwarded || undefined,
  });
}

function totalUsage(named: NamerResult | undefined, judge: JudgeResult | undefined) {
  if (!named && !judge) return undefined;
  return {
    input: (named?.tokenUsage?.input ?? 0) + (judge?.tokenUsage?.input ?? 0),
    output: (named?.tokenUsage?.output ?? 0) + (judge?.tokenUsage?.output ?? 0),
    cacheRead: (named?.tokenUsage?.cacheRead ?? 0) + (judge?.tokenUsage?.cacheRead ?? 0),
    cacheWrite: (named?.tokenUsage?.cacheWrite ?? 0) + (judge?.tokenUsage?.cacheWrite ?? 0),
  };
}

/** The last few rail decisions, as the judge sees them: a retry after a denial is signal. */
function recentDecisionsForJudge(state: RuntimeState): string[] {
  return recentEvents(state).map(
    (event) => `${event.decision} ${event.toolName}${event.capabilities?.length ? ` (${event.capabilities.join(", ")})` : ""}: ${textPrefix(event.reason, 160)}`,
  );
}

/**
 * A judge failure degrades to `ask` rather than to allow or to a stopped turn:
 * the table already established that this class needs a human or a careful
 * reviewer, and the judge's own decision rules resolve ambiguity to ask.
 */
async function runJudgeStage(
  params: EnforceParams,
  resolution: CapabilityResolution,
): Promise<{ disposition: RailDecision; judge?: JudgeResult; telemetry?: RailJudgeTelemetry; fallbackReason: string }> {
  const { ctx, state, config, trace, event } = params;
  if (!classifierEnabled(config, state.classifier)) {
    addTraceStage(trace, "judge", "skipped", "classifier is off, so the judge cannot run");
    return { disposition: "ask", fallbackReason: `${resolution.decidedBy.id} is set to judge but the classifier is off` };
  }
  const model = describeModel(() => resolveJudgeModel(ctx, config, state.classifier));
  const startedAt = performance.now();
  try {
    const judge = await withWorkingMessage(ctx, "Judging...", () =>
      judgeToolCall({
        ctx,
        config,
        state: state.classifier,
        toolName: event.toolName,
        input: event.input,
        labels: resolution.labels,
        authorizationEvidence: params.named?.authorizationEvidence,
        recentGuardDecisions: recentDecisionsForJudge(state),
        completeFn: params.completeFn,
        recordUsage: railUsageRecorder(state, "judge"),
        unsandboxed: params.review?.unsandboxed,
      }),
    );
    const latencyMs = Math.round(performance.now() - startedAt);
    addTraceStage(trace, "judge", judge.decision, `${judge.decision} · ${judge.reason} (model ${model ?? "unknown"}, ${latencyMs}ms)`);
    recordModelCall(state, { role: "judge", model, latencyMs, usage: judge.tokenUsage });
    recordJudgement(state, {
      at: Date.now(),
      toolName: event.toolName,
      target: actionTarget(event.toolName, event.input),
      labels: resolution.labels,
      verdict: judge.decision,
      reason: judge.reason,
      latencyMs,
      inputTokens: judge.tokenUsage?.input ?? 0,
      outputTokens: judge.tokenUsage?.output ?? 0,
      model,
    });
    return {
      disposition: judge.decision,
      judge,
      telemetry: {
        model,
        verdict: judge.decision,
        // The judge's own reason is memory core (the judgement ring replays
        // from it), unlike the latency/usage detail around it.
        reason: judge.reason,
        latencyMs,
        attempts: judge.attempts,
        usage: judge.tokenUsage ? { input: judge.tokenUsage.input, output: judge.tokenUsage.output, cacheRead: judge.tokenUsage.cacheRead, cacheWrite: judge.tokenUsage.cacheWrite } : undefined,
      },
      fallbackReason: "",
    };
  } catch (error) {
    // Same enrichment and the same by-kind counters as a namer failure: the
    // judge runs on the same completeText machinery, so a provider incident
    // that shows up here is the same incident, and used to be invisible to
    // stats.errors entirely.
    const reason = describeClassifierFailure(error, { model });
    const failure = classifyClassifierFailure(error);
    const attempted = classifierFailureContext(error);
    state.classifier.lastError = reason;
    recordClassifierError(state, event.toolName, `judge: ${reason}`, failure.category);
    addTraceStage(trace, "judge", "error", `judge failed: ${reason} — falling back to ask`);
    appendRailTelemetry(state, {
      kind: "error",
      tool: event.toolName,
      reason: `judge: ${reason}`,
      failureKind: failure.category,
      attempts: attempted?.attempts,
      latencyMs: Math.round(performance.now() - startedAt),
      model: attempted?.model ?? model,
    });
    return { disposition: "ask", fallbackReason: `the escalation reviewer could not run (${reason})` };
  }
}
