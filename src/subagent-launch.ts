// pi-subagents' `subagent_launch`: the nested tool call pi-subagents (>= 0.90)
// makes before it starts each workflow child, so permission extensions can
// review the launch. Its input is
//   { workflowRunId, key, agent?, task?, cwd?, model?, async?, worktree?,
//     resume?, commands?: [{ command, cwd?, env? }], output? }
// (docs/workflows.md, "Approving workflow children in permission
// extensions"). Blocking the call stops that child, its commands and its
// output file.
//
// The child itself needs no review here: it runs under its own rail instance
// (src/subagents-interop.ts registers the rail for every native child). What
// does need review is what pi-subagents runs on the HOST on the child's
// behalf: `commands` (gate / acceptance.verify shell commands, run after the
// child finishes, outside any sandbox) and `output` (a file pi-subagents
// writes). This module only parses the input and builds what the reviewer
// and the user see; the interceptor runs each part through the ordinary
// bash and write pipelines (reviewSubagentLaunch in src/interceptor.ts).
import path from "node:path";
import { textPrefix } from "./util.ts";

export const SUBAGENT_LAUNCH_TOOL = "subagent_launch";

export interface LaunchCommand {
  command: string;
  /** Absolute; absent when the child's own cwd is (a resumed or placed child). */
  cwd?: string;
  /** Only the variables the command sets on top of the parent's environment. */
  env: Record<string, string>;
}

export interface SubagentLaunch {
  workflowRunId?: string;
  key?: string;
  agent?: string;
  task?: string;
  cwd?: string;
  model?: string;
  async?: boolean;
  worktree?: boolean;
  resume?: boolean;
  commands: LaunchCommand[];
  output?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const optionalString = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

/**
 * Parses the launch input. Anything malformed in the parts the rail reviews —
 * commands, their cwd and env, the output path — is an error, not something
 * to skip: an unreviewable host command must not run.
 */
export function parseSubagentLaunch(input: unknown): { ok: true; launch: SubagentLaunch } | { ok: false; reason: string } {
  if (!isRecord(input)) return { ok: false, reason: "the launch input is not an object" };
  const commands: LaunchCommand[] = [];
  if (input.commands !== undefined) {
    if (!Array.isArray(input.commands)) return { ok: false, reason: "commands is not a list" };
    for (const [index, raw] of input.commands.entries()) {
      if (!isRecord(raw) || typeof raw.command !== "string" || !raw.command.trim()) return { ok: false, reason: `command ${index + 1} has no command text` };
      if (raw.cwd !== undefined && (typeof raw.cwd !== "string" || !path.isAbsolute(raw.cwd))) return { ok: false, reason: `command ${index + 1} has a cwd that is not an absolute path` };
      const env: Record<string, string> = {};
      if (raw.env !== undefined) {
        if (!isRecord(raw.env)) return { ok: false, reason: `command ${index + 1} has an env that is not an object` };
        for (const [name, value] of Object.entries(raw.env)) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== "string") return { ok: false, reason: `command ${index + 1} sets an environment variable the rail cannot show faithfully (${textPrefix(name, 40)})` };
          env[name] = value;
        }
      }
      commands.push({ command: raw.command, ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}), env });
    }
  }
  if (input.output !== undefined && (typeof input.output !== "string" || !path.isAbsolute(input.output))) {
    return { ok: false, reason: "output is not an absolute path" };
  }
  if (input.cwd !== undefined && typeof input.cwd !== "string") return { ok: false, reason: "cwd is not a path" };
  return {
    ok: true,
    launch: {
      workflowRunId: optionalString(input.workflowRunId),
      key: optionalString(input.key),
      agent: optionalString(input.agent),
      task: optionalString(input.task),
      cwd: optionalString(input.cwd),
      model: optionalString(input.model),
      async: typeof input.async === "boolean" ? input.async : undefined,
      worktree: input.worktree === true ? true : undefined,
      resume: input.resume === true || isRecord(input.resume) ? true : undefined,
      commands,
      output: optionalString(input.output),
    },
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command as the shell will effectively run it: entering its cwd and
 * exporting its env additions first. This is what the namer, the judge and
 * the user review, so a cwd outside the project or a variable like PATH or
 * GIT_SSH_COMMAND is in plain view. The deterministic rules still match the
 * bare command (ReviewContext.ruleCommand), so a user's deny rule applies.
 */
export function effectiveLaunchCommand(entry: LaunchCommand, launch: SubagentLaunch): string {
  const cwd = entry.cwd ?? launch.cwd;
  const parts: string[] = [];
  if (cwd) parts.push(`cd ${shellQuote(cwd)}`);
  const env = Object.entries(entry.env);
  if (env.length > 0) parts.push(`export ${env.map(([name, value]) => `${name}=${shellQuote(value)}`).join(" ")}`);
  parts.push(entry.command);
  return parts.join(" && ");
}

/** One line naming the child: agent, workflow key and the start of the task. */
export function describeLaunch(launch: SubagentLaunch): string {
  const agent = launch.agent ?? "(default agent)";
  const key = launch.key ? ` · step "${textPrefix(launch.key, 60)}"` : "";
  const task = launch.task ? ` · task "${textPrefix(launch.task.replace(/\s+/g, " ").trim(), 80)}"` : "";
  return `subagent ${agent}${key}${task}`;
}

/**
 * Leads every approval dialog for a launch part: which child, what pi-subagents
 * will do on the host, and that none of it is sandboxed.
 */
export function launchPreamble(launch: SubagentLaunch, part: string): string {
  const lines = [
    `pi-subagents is about to start a workflow child: ${describeLaunch(launch)}.`,
    ...(launch.cwd ? [`Child cwd: ${launch.cwd}${launch.worktree ? " (a new worktree of it)" : ""}`] : []),
    "",
    `Under review: ${part}.`,
  ];
  if (launch.commands.length > 0) {
    lines.push("", "Host commands it will run after the child finishes (NOT sandboxed — they run directly on this machine):");
    launch.commands.forEach((entry, index) => {
      const env = Object.keys(entry.env);
      lines.push(`  ${index + 1}. ${textPrefix(entry.command, 200)}${entry.cwd ? `  [cwd ${entry.cwd}]` : ""}${env.length ? `  [env ${env.join(", ")}]` : ""}`);
    });
  }
  if (launch.output) lines.push("", `Output file it will write: ${launch.output}`);
  return lines.join("\n");
}
