// What the namer and the judge are shown beyond the action's own input: the
// parts that decide what an action really does but that the projection
// (src/intercepted-tools.ts) leaves out. Computed for the reviewer's prompt
// only, never for telemetry, so script text does not land in session files.
//
// - flagged: text the content screen tripped on that lies past the prefix a
//   write or edit projection shows. Without it the reviewer is asked about a
//   file whose risky line it cannot see.
// - scripts: the text of script files a bash command runs. `python x.py` says
//   nothing about what x.py does, and models write scripts far too involved to
//   judge by pattern, so the reviewer reads them.
//
// Finding the scripts is word matching, not parsing: a script reached through
// a variable, an import, a makefile or a package.json entry is missed, and the
// reviewer then sees what it saw before. The sandbox bounds those either way.
import fs from "node:fs";
import path from "node:path";
import type { ResolvedRailConfig } from "./config.ts";
import { screenText, writtenContentOf } from "./content-screen.ts";
import { expandHome } from "./paths.ts";
import { denyReadMatch } from "./policy.ts";
import { textPrefix } from "./util.ts";

/** Longest script text shown whole; a longer one is cut and marked truncated. */
export const SCRIPT_CHARS = 24_000;
/** Scripts shown per command. */
export const MAX_SCRIPTS = 3;

export interface ScriptEvidence {
  path: string;
  text?: string;
  /** Why the text is cut or missing; the namer adds `unclassified` when present. */
  incomplete?: string;
}

const SCRIPT_EXTENSION = /\.(py|sh|bash|zsh|js|mjs|cjs|ts|mts|rb|pl|php|swift|lua)$/i;
const INTERPRETER = /^(python[\d.]*|pypy[\d.]*|bash|sh|zsh|dash|ksh|fish|node|deno|bun|tsx|ts-node|ruby|perl|php|swift|lua|source|\.)$/;
/** Commands that run the command after them: the word that follows is still a head. */
const WRAPPER = /^(env|time|nohup|exec|command|sudo|nice|uv|poetry|pipenv|npx|run|then|do|else|if|while|until|!|\{)$/;

/** Files the command names where a program would be run from, in order, resolved against any literal `cd`. */
export function scriptPathsIn(command: string, cwd: string): string[] {
  const found: string[] = [];
  let dir = cwd;
  let at: "head" | "script" | "cd" | "args" = "head";
  for (const token of command.match(/"[^"\n]*"|'[^'\n]*'|&&|\|\||[;&|()\n]|[^\s;&|()"']+/g) ?? []) {
    if (/^(&&|\|\||[;&|()\n])$/.test(token)) {
      at = "head";
      continue;
    }
    if (at === "args") continue;
    const word = token.replace(/^["']|["']$/g, "");
    if (at === "cd") {
      dir = path.resolve(dir, expandHome(word));
      at = "args";
    } else if (at === "head") {
      if (/^\w+=/.test(word) || WRAPPER.test(word)) continue;
      if (word === "cd") at = "cd";
      else if (INTERPRETER.test(path.basename(word))) at = "script";
      else {
        if (word.includes("/")) found.push(path.resolve(dir, expandHome(word)));
        at = "args";
      }
    } else if (/^-(c|e|m|p)$|^--(eval|print|command)$|^-$|^</.test(word)) {
      // Inline code or a module: the command text already carries it, or there is no file to show.
      at = "args";
    } else if (!word.startsWith("-") && word !== "run") {
      found.push(path.resolve(dir, expandHome(word)));
      at = "args";
    }
  }
  return [...new Set(found)];
}

function readScript(file: string, config: ResolvedRailConfig, cwd: string): ScriptEvidence | undefined {
  try {
    if (!fs.statSync(file).isFile()) return undefined;
    if (denyReadMatch(config, cwd, file)) return { path: file, incomplete: "not shown: the file is on the denied-read list" };
    const handle = fs.openSync(file, "r");
    let text: string;
    let size: number;
    try {
      size = fs.fstatSync(handle).size;
      // UTF-8 is at most 4 bytes a character, so this always reaches SCRIPT_CHARS.
      const buffer = Buffer.alloc(Math.min(size, SCRIPT_CHARS * 4));
      text = buffer.toString("utf8", 0, fs.readSync(handle, buffer, 0, buffer.length, 0));
    } finally {
      fs.closeSync(handle);
    }
    // A compiled program has no text to review; it is an ordinary command.
    if (text.includes("\0") || (!SCRIPT_EXTENSION.test(file) && !text.startsWith("#!"))) return undefined;
    if (text.length <= SCRIPT_CHARS && size <= SCRIPT_CHARS * 4) return { path: file, text };
    return { path: file, text: text.slice(0, SCRIPT_CHARS), incomplete: `truncated: only the first ${SCRIPT_CHARS} characters are shown` };
  } catch {
    // Not there yet (the same command may create it) or unreadable: nothing to show.
    return undefined;
  }
}

/** The scripts a bash command runs, as they are on disk before it starts. */
export function scriptEvidence(command: string, cwd: string, config: ResolvedRailConfig): ScriptEvidence[] {
  const scripts = scriptPathsIn(command, cwd)
    .map((file) => readScript(file, config, cwd))
    .filter((entry): entry is ScriptEvidence => entry !== undefined);
  return scripts.map((entry, index) => (index < MAX_SCRIPTS ? entry : { path: entry.path, incomplete: `not shown: only the first ${MAX_SCRIPTS} scripts are` }));
}

/**
 * Screen hits in a write or edit that the projected prefixes do not show, each
 * with the text around it. Credential hits carry their kind only: the point
 * is that a secret is there, not to send it to the reviewer.
 */
export function flaggedBeyond(toolName: string, input: Record<string, unknown>, inputSummary: Record<string, unknown>): string[] {
  const content = writtenContentOf(toolName, input);
  if (!content) return [];
  const edits = Array.isArray(inputSummary.edits) ? (inputSummary.edits as Array<{ newTextPrefix?: string }>) : [];
  const shown = typeof inputSummary.contentPrefix === "string" ? inputSummary.contentPrefix : edits.map((edit) => edit.newTextPrefix ?? "").join("\n");
  const seen = new Set(screenText(shown).map((hit) => hit.detail));
  return screenText(content)
    .filter((hit) => !seen.has(hit.detail))
    .map((hit) => {
      if (hit.kind === "credential-shape" || hit.index === undefined) return `${hit.kind}: ${hit.detail}`;
      return `${hit.kind}: ${hit.detail}: "${textPrefix(content.slice(Math.max(0, hit.index - 120), hit.index + 280), 400)}"`;
    });
}
