import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  DEFAULT_BASH_TIMEOUT_SEC,
  MAX_BASH_TIMEOUT_SEC,
} from "../config/constants.js";
import { SECRET_ENV_KEYS } from "../config/env.js";
import { ensureScratchDir } from "../scratch.js";
import { BackgroundTaskManager } from "./background.js";
import { resolveWithin } from "./paths.js";
import type { ToolSpec } from "./registry.js";

const READ_ONLY_BASH_CMDS = new Set(["cat", "head", "tail", "sed", "grep", "wc", "nl"]);
const BASH_INSPECTION_CMDS = new Set(["echo", "printf", "ls", "stat"]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "rev-parse"]);
const PACKAGE_CHECK_RE = /^(?:npm|yarn|pnpm|bun)\s+(?:run\s+ci|(?:run\s+)?(?:test|typecheck|check|lint|build|verify|e2e))(?=[:\-\s]|$)/;
const TEST_RUNNER_RE = /^(?:vitest|jest|pytest|py\.test|tsc|go\s+test|cargo\s+test|make\s+\S*(?:test|check|lint)\S*|nox|tox|python(?:3(?:\.\d+)?)?\s+-m\s+unittest)(?=\s|$)/;
const PYTHON_CHECK_HEREDOC = /(?:^|&&\s*)python(?:3(?:\.\d+)?)?\s+-\s+<<-?\s*(['"]?)(\w+)\1$/;

interface BashSegment {
  cmd: string;
  args: string[];
}

// Split on shell list operators and reject constructs that may run another command or write to a file.
function splitShellSegments(command: string, allowDiscardStderr: boolean): string[] | null {
  const segments: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (quote === '"' && (c === "`" || command.startsWith("$(", i))) return null;
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; cur += c; continue; }
    if (c === "\\") { cur += c + (command[i + 1] ?? ""); i++; continue; }
    const discardStderr = "2>/dev/null";
    if (allowDiscardStderr && (cur === "" || /\s$/.test(cur)) && command.startsWith(discardStderr, i)) {
      const next = command[i + discardStderr.length];
      if (next === undefined || /[\s;&|]/.test(next)) {
        i += discardStderr.length - 1;
        continue;
      }
    }
    if (c === "|" && command[i + 1] !== "|") return null;
    if (c === "<" || c === ">" || c === "`") return null;
    if (c === "$" && command[i + 1] === "(") return null;
    if (c === ";") { segments.push(cur); cur = ""; continue; }
    if (c === "\n" || c === "\r") { segments.push(cur); cur = ""; continue; }
    if (c === "&") {
      if (command[i + 1] !== "&") return null;
      segments.push(cur); cur = ""; i++; continue;
    }
    if (c === "|" && command[i + 1] === "|") { segments.push(cur); cur = ""; i++; continue; }
    cur += c;
  }
  if (quote) return null;
  segments.push(cur);
  return segments.map((s) => s.trim()).filter(Boolean);
}

function tokenizeShellWords(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let has = false;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
      has = true;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; has = true; continue; }
    if (c === "\\") { cur += segment[i + 1] ?? ""; i++; has = true; continue; }
    if (/\s/.test(c)) {
      if (has) tokens.push(cur);
      cur = ""; has = false;
      continue;
    }
    cur += c; has = true;
  }
  if (has) tokens.push(cur);
  return tokens;
}

function expandVars(token: string, vars: Map<string, string>): string {
  return token.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => vars.get(a ?? b) ?? m);
}

// Segments that are pure VAR=val assignments carry into later segments (e.g. R=dir; sed -n '1p' $R/f).
function parseReadOnlySegments(command: string, forInspection = false): BashSegment[] | null {
  const rawSegments = splitShellSegments(command, forInspection);
  if (!rawSegments?.length) return null;
  const vars = new Map<string, string>();
  const out: BashSegment[] = [];
  for (const raw of rawSegments) {
    const tokens = tokenizeShellWords(raw).map((t) => expandVars(t, vars));
    while (tokens.length) {
      const m = tokens[0].match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
      if (!m) break;
      vars.set(m[1], m[2]);
      tokens.shift();
    }
    if (!tokens.length) continue;
    const cmd = path.basename(tokens[0]);
    const args = tokens.slice(1);
    if (forInspection && (BASH_INSPECTION_CMDS.has(cmd) || cmd === "git")) {
      if (cmd === "git") {
        const [subcommand, stashAction] = args;
        if (!READ_ONLY_GIT_SUBCOMMANDS.has(subcommand) && !(subcommand === "stash" && stashAction === "list")) return null;
        if (args.some((arg) => {
          const option = arg.split("=", 1)[0];
          return option.startsWith("--o") && "--output".startsWith(option);
        })) return null;
      }
      out.push({ cmd, args });
      continue;
    }
    if (!READ_ONLY_BASH_CMDS.has(cmd)) return null;
    if (args.includes("--in-place")) return null;
    if (cmd === "sed" && args.some((t) => /^-[A-Za-z]*i[A-Za-z]*$/.test(t))) return null;
    out.push({ cmd, args });
  }
  return out.length ? out : null;
}

export function isReadOnlyBashCommand(command: string): boolean {
  return parseReadOnlySegments(command, true) !== null;
}

export function isBashVerificationCommand(command: string): boolean {
  if (command.includes("||")) return false;
  const [header, ...body] = command.trim().split(/\r?\n/);
  const heredoc = PYTHON_CHECK_HEREDOC.exec(header.trimEnd());
  if (heredoc) {
    return body.at(-1)?.trim() === heredoc[2] && body.slice(0, -1).some((line) => /^\s*assert\s/.test(line));
  }
  const last = splitShellSegments(command, true)?.at(-1)?.replace(/^(?:npx|uv run)\s+/, "");
  return last !== undefined &&
    (PACKAGE_CHECK_RE.test(last) || TEST_RUNNER_RE.test(last) || /^(?:test|cmp)\s+\S/.test(last));
}

export function bashReadPaths(command: string, cwd: string): string[] {
  const segments = parseReadOnlySegments(command);
  if (!segments) return [];
  const paths: string[] = [];
  for (const { cmd, args } of segments) {
    let skipNext = false;
    let positional = 0;
    let onlyPositional = false;
    let scriptSupplied = false;
    for (const t of args) {
      if (skipNext) { skipNext = false; continue; }
      if (!onlyPositional && t === "--") { onlyPositional = true; continue; }
      if (!onlyPositional && t.startsWith("-") && t !== "-") {
        if (t === "-e") { skipNext = true; scriptSupplied = true; }
        else if (t === "-f") skipNext = true;
        else if ((cmd === "head" || cmd === "tail") && t === "-n") skipNext = true;
        else if (cmd === "grep" && ["-m", "-A", "-B", "-C", "-d"].includes(t)) skipNext = true;
        continue;
      }
      positional++;
      if ((cmd === "sed" || cmd === "grep") && positional === 1 && !scriptSupplied) continue;
      if (!t || t.includes("$")) continue;
      try {
        const resolved = resolveWithin(cwd, t);
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) paths.push(resolved);
      } catch { /* not a project file */ }
    }
  }
  return paths;
}

const bashSchema = z.object({
  command: z.string().min(1),
  timeoutSeconds: z.number().int().positive().max(MAX_BASH_TIMEOUT_SEC).optional(),
  run_in_background: z.boolean().optional(),
  verification: z.boolean().optional(),
});

export const bash: ToolSpec = {
  name: "bash",
  description:
    "Run a shell command in the working directory (bash -c, timed out, output truncated). Requires permission. Use for tests/builds/git status. Set run_in_background: true for long-running commands (servers, watchers, long test suites): it returns immediately with a task id and you get a <bash_notification> with the output when it finishes. The user can also detach a running foreground command with Ctrl+B.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string" },
      timeoutSeconds: {
        type: "number",
        description: `default ${DEFAULT_BASH_TIMEOUT_SEC}, max ${MAX_BASH_TIMEOUT_SEC}; unset = no timeout when run_in_background`,
      },
      run_in_background: {
        type: "boolean",
        description: "run detached; returns immediately, completion arrives as <bash_notification>",
      },
      verification: {
        type: "boolean",
        description: "Set true for a foreground check of the requested result that exits nonzero if it fails. Use this for custom assertions, artifact validation, or a script that checks its output after generating it.",
      },
    },
    required: ["command"],
  },
  schema: bashSchema,
  requiresPermission: true,
  // Empty marker list: the loop treats bash specially (bounded tree snapshot).
  checkpointPaths: () => [],
  preview(raw) {
    const args = bashSchema.parse(raw);
    return `$ ${args.command}${args.run_in_background ? "  (background)" : ""}`;
  },
  async execute(raw, ctx) {
    const args = bashSchema.parse(raw);
    const env = { ...process.env };
    for (const k of SECRET_ENV_KEYS) delete env[k];

    if (ctx.signal?.aborted) return `$ ${args.command}\n[interrupted before start]`;

    if (ctx.scratchDir) ensureScratchDir(ctx.scratchDir);

    const manager = ctx.backgroundTasks ?? new BackgroundTaskManager();
    const timeoutMs = args.run_in_background
      ? args.timeoutSeconds !== undefined
        ? args.timeoutSeconds * 1000
        : null
      : (args.timeoutSeconds ?? DEFAULT_BASH_TIMEOUT_SEC) * 1000;

    const { id, foregroundPromise } = manager.spawnBash({
      command: args.command,
      cwd: ctx.cwd,
      env,
      signal: ctx.signal,
      timeoutMs,
      background: args.run_in_background === true,
    });
    if (args.run_in_background) {
      return `$ ${args.command}\n[started in background as ${id}]`;
    }
    const output = await foregroundPromise!;
    const result = manager.get(id);
    if (result?.status === "done" && !result.backgrounded) ctx.onBashSuccess?.();
    if (ctx.readFiles) for (const p of bashReadPaths(args.command, ctx.cwd)) ctx.readFiles.add(p);
    return output;
  },
};
