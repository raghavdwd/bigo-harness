import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { SUMMARY_MARKER } from "../agent/compact.js";
import { runAgent } from "../agent/loop.js";
import { addUsage, priceUsage, type CostLedger, type Message, type Pricing, type Provider, type Usage } from "../agent/types.js";
import { EVAL_MAX_STEPS } from "../config/constants.js";
import { resolveHarnessHome } from "../config/env.js";
import { resolveWithin } from "../tools/paths.js";
import { excerpt, toPosixPath } from "../util.js";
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
  scenario?: EvalScenario;
  createdAt: string;
}

interface ExpectedRead {
  path: string;
  minResultChars?: number;
}

interface EvalScenario {
  files: Record<string, string>;
  history?: Message[];
  memory?: string;
  steering?: { afterRead: string; text: string };
  expect: {
    /** Exact contents of the files that should change. All other files must stay the same. */
    changes: Record<string, string>;
    reads?: ExpectedRead[];
    response: string;
    compacted?: boolean;
  };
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
  elapsedMs: number;
  costUsd?: number;
  unpricedRequests?: number;
  changedFiles?: string[];
  failures?: string[];
  checkOutput?: string;
  error?: string;
}

export interface EvalScore {
  total: number;
  passed: number;
  totalTokens: number;
  elapsedMs: number;
  totalCostUsd?: number;
  unpricedRequests: number;
  results: EvalResult[];
}

export interface EvalRunDeps {
  provider: Provider;
  model: string;
  makeSystemPrompt: (snapshotCwd: string, addendum?: string, memorySnapshot?: string) => string;
  pricing?: Pricing;
  costLedger?: CostLedger;
  maxSteps?: number;
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist"]);
const SCENARIO_TOOLS = new Set(["read_file", "list_files", "glob", "write_file", "edit_file", "multi_edit_file"]);

function snapshotProject(cwd: string, dest: string): void {
  fs.cpSync(cwd, dest, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(cwd, src);
      if (!rel) return true;
      return !rel.split(path.sep).some((part) => SKIP_DIRS.has(part));
    },
  });
}

function runCheck(check: string, cwd: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile("bash", ["-c", check], { cwd, timeout: 60_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const output = `${stdout}${stderr}`.trim().slice(0, 500);
      resolve({ ok: !err, output });
    });
  });
}

function pathInCall(target: unknown, cwd: string): string | undefined {
  try {
    if (typeof target === "string") return toPosixPath(path.relative(cwd, resolveWithin(cwd, target)));
  } catch {
    return undefined;
  }
}

function scoreScenario(
  scenario: EvalScenario,
  snapshot: string,
  result: Awaited<ReturnType<typeof runAgent>>,
  reads: Map<string, number>,
): { pass: boolean; changedFiles: string[]; failures: string[] } {
  const { expect } = scenario;
  const failures: string[] = [];
  const files = fs.readdirSync(snapshot, { recursive: true, encoding: "utf8" }).map(toPosixPath);
  const candidates = new Set([...files, ...Object.keys(scenario.files), ...Object.keys(expect.changes)]);
  const changedFiles: string[] = [];
  for (const file of [...candidates].sort()) {
    const target = resolveWithin(snapshot, file);
    const content = fs.statSync(target, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(target, "utf8") : undefined;
    const initial = Object.hasOwn(scenario.files, file) ? scenario.files[file] : undefined;
    if (content !== initial) changedFiles.push(file);
    if (Object.hasOwn(expect.changes, file)) {
      if (content !== expect.changes[file]) failures.push(`Incorrect contents in ${file}.`);
    } else if (content !== initial) {
      failures.push(`Unexpected change to ${file}.`);
    }
  }
  for (const expected of expect.reads ?? []) {
    if ((reads.get(expected.path) ?? -1) < (expected.minResultChars ?? 0)) {
      failures.push(`Missing successful read_file for ${expected.path}${expected.minResultChars ? ` (at least ${expected.minResultChars} result characters)` : ""}.`);
    }
  }
  if (scenario.steering && !result.userInputs.includes(scenario.steering.text)) failures.push("The queued correction was not delivered.");
  if (expect.compacted && !result.messages[1]?.content?.startsWith(SUMMARY_MARKER)) failures.push("Conversation compaction did not run.");
  if (result.completed && result.text.trim() !== expect.response) {
    failures.push(`Expected final response ${JSON.stringify(expect.response)}. Received ${JSON.stringify(excerpt(result.text.trim(), 160))}.`);
  }
  if (!result.completed) {
    const reason = result.text.split("\n").find((line) => line.startsWith("[stopped:"));
    failures.push(reason ?? "The agent did not complete the turn.");
  }
  return { pass: failures.length === 0, changedFiles, failures };
}

/** Run a fixture or project copy, then score its configured expectations. */
export async function runEvalTask(
  task: EvalTask,
  deps: EvalRunDeps,
  addendum?: string,
): Promise<EvalResult> {
  const started = performance.now();
  let usage: Usage = { promptTokens: 0, completionTokens: 0 };
  const metrics = () => ({
    task,
    tokens: usage.promptTokens + usage.completionTokens,
    costUsd: usage.costUsd,
    unpricedRequests: usage.unpricedRequests,
    elapsedMs: Math.round(performance.now() - started),
  });
  let dir: string | undefined;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-eval-"));
    const snapshot = fs.realpathSync(dir);
    const scenario = task.scenario;
    const seededReadFiles = new Set<string>();
    if (scenario) {
      for (const [file, content] of Object.entries(scenario.files)) {
        const target = resolveWithin(snapshot, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, "utf8");
        seededReadFiles.add(target);
      }
    } else {
      snapshotProject(task.cwd, snapshot);
    }
    const readCalls = new Map<string, string>();
    const reads = new Map<string, number>();
    let pendingCorrection = "";
    const result = await runAgent({
      provider: {
        async stream(...args) {
          const response = await deps.provider.stream(...args);
          usage = addUsage(usage, priceUsage(response.usage, deps.pricing));
          return response;
        },
      },
      model: deps.model,
      cwd: snapshot,
      task: task.task,
      systemPrompt: deps.makeSystemPrompt(snapshot, addendum, scenario ? scenario.memory ?? "" : undefined),
      history: scenario?.history,
      allowedTools: scenario ? SCENARIO_TOOLS : undefined,
      maxSteps: Math.min(deps.maxSteps ?? EVAL_MAX_STEPS, EVAL_MAX_STEPS),
      pricing: deps.pricing,
      costLedger: deps.costLedger,
      permission: async () => true,
      readFiles: seededReadFiles,
      ...(scenario && {
        onToolCall: (name: string, args: Record<string, unknown>, id: string) => {
          if (name !== "read_file") return;
          const file = pathInCall(args?.path, snapshot);
          if (file !== undefined) readCalls.set(id, file);
        },
        onToolResult: (name: string, content: string, isError: boolean, id: string) => {
          if (name !== "read_file") return;
          const file = readCalls.get(id);
          readCalls.delete(id);
          if (isError || file === undefined) return;
          if (scenario.steering?.afterRead === file && !reads.has(file)) {
            pendingCorrection = scenario.steering.text;
          }
          reads.set(file, Math.max(reads.get(file) ?? 0, content.length));
        },
        getSteeringMessages: (): Message[] => {
          if (!pendingCorrection) return [];
          const message: Message = { role: "user", content: pendingCorrection };
          pendingCorrection = "";
          return [message];
        },
      }),
    });
    if (scenario) {
      const score = scoreScenario(scenario, snapshot, result, reads);
      return { ...metrics(), ...score };
    }
    if (task.check) {
      const check = await runCheck(task.check, snapshot);
      return {
        ...metrics(),
        pass: check.ok && !result.interrupted,
        checkOutput: check.output || undefined,
      };
    }
    const toolErrors = result.messages.filter(
      (m) => m.role === "tool" && typeof m.content === "string" && m.content.startsWith("Error in"),
    ).length;
    return {
      ...metrics(),
      pass: !result.interrupted && !result.text.includes("[stopped:") && toolErrors === 0,
    };
  } catch (err) {
    return { ...metrics(), pass: false, error: (err as Error).message };
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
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
    elapsedMs: results.reduce((n, r) => n + r.elapsedMs, 0),
    totalCostUsd: results.some((r) => r.costUsd !== undefined) ? totalCost : undefined,
    unpricedRequests: results.reduce((n, r) => n + (r.unpricedRequests ?? 0), 0),
    results,
  };
}
