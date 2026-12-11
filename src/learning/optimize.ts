import type { Provider } from "../agent/types.js";
import {
  runEvalSet,
  type EvalScore,
  type EvalTask,
} from "./evals.js";

export interface PromptCandidate {
  text: string;
  score: EvalScore;
}

export const VARIANT_SEPARATOR = "===VARIANT===";

export function parseVariants(raw: string, maxChars = 1500): string[] {
  const parts = raw.includes(VARIANT_SEPARATOR)
    ? raw.split(VARIANT_SEPARATOR)
    : [raw];
  return parts
    .map((p) => p.trim().replace(/^```(?:text|md)?\s*|\s*```$/g, "").trim())
    .filter((p) => p.length >= 20)
    .map((p) => (p.length > maxChars ? `${p.slice(0, maxChars).trimEnd()}…` : p))
    .slice(0, 3);
}

/** Reflection call: propose up to 3 short prompt addenda from eval failures. */
export async function generatePromptVariants(opts: {
  provider: Provider;
  model: string;
  baselinePrompt: string;
  failures: { task: EvalTask; error?: string; checkOutput?: string }[];
}): Promise<string[]> {
  let text = "";
  await opts.provider.stream(
    opts.model,
    [
      {
        role: "system",
        content: [
          "You optimize a coding agent's system prompt (GEPA-style).",
          `Propose up to 3 candidate ADDENDA: short extra instruction blocks (≤1500 chars each) to APPEND to the current prompt.`,
          `Separate candidates with a line containing exactly ${VARIANT_SEPARATOR}. Output only the candidates, no explanation.`,
          "Target the observed failures: be specific, actionable, and general (not task-idiosyncratic). Prefer grounding, verification, and tool-use rules that apply broadly.",
        ].join("\n"),
      },
      {
        role: "user",
        content: [
          "Current system prompt (excerpt):",
          opts.baselinePrompt.slice(0, 6000),
          "",
          "Eval failures to fix:",
          opts.failures.length
            ? opts.failures
                .map(
                  (f) =>
                    `- task: ${f.task.task.slice(0, 200)}\n  check: ${f.task.check ?? "(none)"}\n  output: ${(f.checkOutput ?? f.error ?? "").slice(0, 300)}`,
                )
                .join("\n")
            : "(none — improve robustness/efficiency generally)",
        ].join("\n"),
      },
    ],
    [],
    (d) => {
      text += d;
    },
  );
  return parseVariants(text);
}

/** Winner = more passes; ties broken by fewer tokens. null when nothing beats baseline. */
export function chooseWinner(
  baseline: EvalScore,
  candidates: PromptCandidate[],
): PromptCandidate | null {
  let best: PromptCandidate | null = null;
  for (const c of candidates) {
    if (
      c.score.passed > baseline.passed ||
      (c.score.passed === baseline.passed && c.score.totalTokens < baseline.totalTokens)
    ) {
      if (
        !best ||
        c.score.passed > best.score.passed ||
        (c.score.passed === best.score.passed && c.score.totalTokens < best.score.totalTokens)
      ) {
        best = c;
      }
    }
  }
  return best;
}

export interface OptimizeResult {
  baseline: EvalScore;
  candidates: PromptCandidate[];
  winner: PromptCandidate | null;
}

export async function optimizePrompts(opts: {
  tasks: EvalTask[];
  provider: Provider;
  model: string;
  makeSystemPrompt: (snapshotCwd: string, addendum?: string) => string;
  variantCount?: number;
}): Promise<OptimizeResult> {
  const deps = {
    provider: opts.provider,
    model: opts.model,
    makeSystemPrompt: opts.makeSystemPrompt,
  };
  const baseline = await runEvalSet(opts.tasks, deps);
  const failures = baseline.results
    .filter((r) => !r.pass)
    .map((r) => ({ task: r.task, error: r.error, checkOutput: r.checkOutput }));
  const variantTexts = await generatePromptVariants({
    provider: opts.provider,
    model: opts.model,
    baselinePrompt: opts.makeSystemPrompt(opts.tasks[0]?.cwd ?? process.cwd()),
    failures,
  });
  const candidates: PromptCandidate[] = [];
  for (const text of variantTexts.slice(0, opts.variantCount ?? 3)) {
    const score = await runEvalSet(opts.tasks, deps, text);
    candidates.push({ text, score });
  }
  return { baseline, candidates, winner: chooseWinner(baseline, candidates) };
}
