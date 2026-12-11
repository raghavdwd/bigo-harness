import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONTEXT_SNIPPET_CHARS,
  CONTEXT_TREE_DEPTH,
  CONTEXT_TREE_LIMIT,
  MAX_INSTRUCTIONS_CHARS,
} from "./config/constants.js";
import { readEnv, resolveHarnessHome } from "./config/env.js";
import { walkFiles } from "./tools/paths.js";

function readSnippet(cwd: string, name: string, max = CONTEXT_SNIPPET_CHARS): string | undefined {
  const p = path.join(cwd, name);
  if (!fs.existsSync(p)) return undefined;
  try {
    return fs.readFileSync(p, "utf8").slice(0, max);
  } catch {
    return undefined;
  }
}

function readInstructionFile(file: string): string | undefined {
  try {
    const raw = fs.readFileSync(file, "utf8");
    if (raw.length <= MAX_INSTRUCTIONS_CHARS) return raw;
    return `${raw.slice(0, MAX_INSTRUCTIONS_CHARS)}\n...[truncated ${raw.length - MAX_INSTRUCTIONS_CHARS} chars]`;
  } catch {
    return undefined;
  }
}

export interface InstructionFile {
  path: string;
  scope: "global" | "project";
  content: string;
}

/** Join non-empty instruction layers (earlier = broader, later = more specific). */
export function joinInstructions(...parts: Array<string | undefined>): string | undefined {
  const present = parts.map((p) => p?.trim()).filter((p): p is string => Boolean(p));
  return present.length ? present.join("\n\n") : undefined;
}

/**
 * Discover AGENTS.md instruction files, broadest first:
 * shared `~/.agents/AGENTS.md`, then `$BIGO_HOME/AGENTS.md`, then every
 * `AGENTS.md` from the git-root ancestor down to the working directory.
 * Duplicates (same real path) are kept once, at their broadest scope.
 */
export function discoverInstructionFiles(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): InstructionFile[] {
  const cfg = readEnv(env);
  const homeDir = cfg.home ?? os.homedir();
  const candidates: { file: string; scope: InstructionFile["scope"] }[] = [
    { file: path.join(homeDir, ".agents", "AGENTS.md"), scope: "global" },
    { file: path.join(resolveHarnessHome(env), "AGENTS.md"), scope: "global" },
  ];

  const dirs: string[] = [];
  let dir = path.resolve(cwd);
  for (;;) {
    dirs.push(dir);
    if (fs.existsSync(path.join(dir, ".git"))) break;
    if (path.resolve(dir) === path.resolve(homeDir)) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const d of dirs.reverse()) {
    candidates.push({ file: path.join(d, "AGENTS.md"), scope: "project" });
  }

  const seen = new Set<string>();
  const out: InstructionFile[] = [];
  for (const { file, scope } of candidates) {
    let real: string;
    try {
      real = fs.realpathSync(file);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    const content = readInstructionFile(real);
    if (content?.trim()) out.push({ path: real, scope, content });
  }
  return out;
}

export interface BuildPromptOptions {
  /** Complete custom-instruction layer (caller combines env + saved + flag), applied last. */
  customInstructions?: string;
  env?: NodeJS.ProcessEnv;
}

export function buildSystemPrompt(cwd: string, opts: BuildPromptOptions = {}): string {
  const env = opts.env ?? process.env;
  const tree = walkFiles(cwd, CONTEXT_TREE_DEPTH).slice(0, CONTEXT_TREE_LIMIT);
  const parts = [
    "You are BigO Harness, a coding agent running in a terminal. You help by reading and changing code in the working directory using tools.",
    "",
    "Rules:",
    "- Use tools to inspect the project before editing; do not guess file contents.",
    "- Prefer edit_file for small changes, write_file for new files. Make minimal, focused changes.",
    "- After changing code, verify with bash (run the project's tests/build when available) and report what you ran.",
    "- If a tool call is denied or fails, read the error and adapt; do not retry the identical failing call.",
    "- Never claim success for something you did not actually do or verify.",
    "- Use web_search for current or external information you are not sure about, and cite the result URLs.",
    "",
    `Working directory: ${cwd}`,
    "",
    "Project files (top levels):",
    tree.join("\n") || "(empty)",
  ];

  const readme = readSnippet(cwd, "README.md");
  if (readme) parts.push("", "README.md (excerpt):", readme);

  const instructions = discoverInstructionFiles(cwd, env);
  if (instructions.length) {
    parts.push(
      "",
      "Instructions (broadest first; more specific files and the user's own instructions below take precedence):",
    );
    for (const f of instructions) {
      parts.push("", `<instructions scope="${f.scope}" path="${f.path}">`, f.content, "</instructions>");
    }
  }

  const custom = joinInstructions(opts.customInstructions);
  if (custom) {
    parts.push("", '<instructions scope="custom">', custom, "</instructions>");
  }

  return parts.join("\n");
}
