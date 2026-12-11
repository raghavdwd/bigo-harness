import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runAgent } from "../agent/loop.js";
import type { Provider } from "../agent/types.js";
import { resolveHarnessHome } from "../config/env.js";
import { loadEpisodes } from "./episodes.js";
import { projectSlug } from "./memory.js";

export interface EvalTask {
  id: string;
  name: string;
  task: string;
  /** Project directory to snapshot for this eval. */
  cwd: string;
  /** Optional shell check run in the sandbox copy; exit 0 = pass. */
  check?: string;
  createdAt: string;
}

export function evalsFile(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveHarnessHome(env), "evals", `${projectSlug(cwd)}.jsonl`);
}

export function loadEvalTasks(cwd: string, env: NodeJS.ProcessEnv = process.env): EvalTask[] {
  try {
    return fs
      .readFileSync(evalsFile(cwd, env), "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as EvalTask];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "task"
  );
}

/** Curate eval tasks from verified-successful episodes (deduped by task text). Returns count added. */
export function curateEvalTasks(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  limit = 5,
): number {
  const existing = loadEvalTasks(cwd, env);
  const seen = new Set(existing.map((t) => t.task.trim().toLowerCase()));
  const fresh: EvalTask[] = [];
  // Most recent successful episodes first (they reflect current code/workflows).
  for (const ep of [...loadEpisodes(cwd, env)].reverse()) {
    if (fresh.length >= limit) break;
    if (ep.outcome !== "completed") continue;
    const task = ep.taskPreview.replace(/\s+/g, " ").trim();
    if (!task || seen.has(task.toLowerCase())) continue;
    seen.add(task.toLowerCase());
    fresh.push({
      id: `${slugify(task)}-${existing.length + fresh.length + 1}`,
      name: slugify(task),
      task,
      cwd: ep.cwd || cwd,
      createdAt: new Date().toISOString(),
    });
  }
  if (!fresh.length) return 0;
  fresh.reverse();
  const file = evalsFile(cwd, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, fresh.map((t) => JSON.stringify(t)).join("\n") + "\n", "utf8");
  return fresh.length;
}

export interface EvalResult {
  task: EvalTask;
  pass: boolean;
  tokens: number;
  costUsd?: number;
  checkOutput?: string;
  error?: string;
}

export interface EvalScore {
  total: number;
  passed: number;
  totalTokens: number;
  totalCostUsd?: number;
  results: EvalResult[];
}

export interface EvalRunDeps {
  provider: Provider;
  model: string;
  makeSystemPrompt: (snapshotCwd: string, addendum?: string) => string;
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist"]);

function snapshotProject(cwd: string): string {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-eval-"));
  fs.cpSync(cwd, dest, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(cwd, src);
      if (!rel) return true;
      return !rel.split(path.sep).some((part) => SKIP_DIRS.has(part));
    },
  });
  return dest;
}

function runCheck(check: string, cwd: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile("bash", ["-c", check], { cwd, timeout: 60_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const output = `${stdout}${stderr}`.trim().slice(0, 500);
      resolve({ ok: !err, output });
    });
  });
}

/**
 * Run one eval task in a throwaway copy of the project with auto-approved
 * permissions inside the sandbox, then score it via its check command
 * (or a no-tool-error completion when no check is defined).
 */
export async function runEvalTask(
  task: EvalTask,
  deps: EvalRunDeps,
  addendum?: string,
): Promise<EvalResult> {
  const snapshot = snapshotProject(task.cwd);
  try {
    const result = await runAgent({
      provider: deps.provider,
      model: deps.model,
      cwd: snapshot,
      task: task.task,
      systemPrompt: deps.makeSystemPrompt(snapshot, addendum),
      maxSteps: 15,
      permission: async () => true,
      readFiles: new Set<string>(),
    });
    const tokens = result.usage.promptTokens + result.usage.completionTokens;
    if (task.check) {
      const check = await runCheck(task.check, snapshot);
      return {
        task,
        pass: check.ok && !result.interrupted,
        tokens,
        costUsd: result.costUsd,
        checkOutput: check.output || undefined,
      };
    }
    const toolErrors = result.messages.filter(
      (m) => m.role === "tool" && typeof m.content === "string" && m.content.startsWith("Error in"),
    ).length;
    return {
      task,
      pass: !result.interrupted && !result.text.includes("[stopped:") && toolErrors === 0,
      tokens,
      costUsd: result.costUsd,
    };
  } catch (err) {
    return { task, pass: false, tokens: 0, error: (err as Error).message };
  } finally {
    fs.rmSync(snapshot, { recursive: true, force: true });
  }
}

export async function runEvalSet(
  tasks: EvalTask[],
  deps: EvalRunDeps,
  addendum?: string,
): Promise<EvalScore> {
  const results: EvalResult[] = [];
  for (const task of tasks) results.push(await runEvalTask(task, deps, addendum));
  const totalCost = results.reduce((n, r) => n + (r.costUsd ?? 0), 0);
  return {
    total: results.length,
    passed: results.filter((r) => r.pass).length,
    totalTokens: results.reduce((n, r) => n + r.tokens, 0),
    totalCostUsd: results.some((r) => r.costUsd !== undefined) ? totalCost : undefined,
    results,
  };
}
