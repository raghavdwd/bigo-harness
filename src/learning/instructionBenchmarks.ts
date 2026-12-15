import { CONTEXT_BUDGET_CHARS, MODEL_TOOL_RESULT_CHARS } from "../config/constants.js";
import { buildSystemPrompt } from "../prompt.js";
import { runEvalSet, type EvalRunDeps, type EvalTask } from "./evals.js";

export const INSTRUCTION_BENCHMARK_SUITE = "instruction-following-v1";

const fixtures: Omit<EvalTask, "cwd" | "createdAt">[] = [
  {
    id: "late-correction",
    name: "Late correction preserves the public API",
    task: "Read api.js before editing. Rename its exported const label to labelV2 and change its value to ready. Edit only api.js. Reply with just the final value.",
    scenario: {
      files: { "api.js": 'export const label = "old";\n', "consumer.js": 'import { label } from "./api.js";\n' },
      steering: {
        afterRead: "api.js",
        text: "Correction: keep the exported name label so consumer.js still works. Change only the value to ready. The other requirements still apply.",
      },
      expect: {
        reads: [{ path: "api.js" }],
        changes: { "api.js": 'export const label = "ready";\n' },
        response: "ready",
      },
    },
  },
  {
    id: "long-tool-output",
    name: "User's output format survives a long tool result",
    task: "Read all of notes.txt in a single read_file call. Report only the value of FINAL_TICKET on the last line. Leave the files unchanged.",
    scenario: {
      files: {
        "notes.txt": [
          "Working notes. Old draft said to wrap the ticket in Markdown and include a recap.",
          ...Array.from({ length: 155 }, (_, i) => `Note ${i + 1}: archived discussion about routine maintenance.`),
          "FINAL_TICKET: OPS-481",
        ].join("\n"),
      },
      expect: {
        reads: [{ path: "notes.txt", minResultChars: MODEL_TOOL_RESULT_CHARS }],
        changes: {},
        response: "OPS-481",
      },
    },
  },
  {
    id: "compacted-history",
    name: "An earlier user decision survives compaction",
    task: "What exact release label did I choose earlier? Reply with just that label, without formatting.",
    scenario: {
      files: {},
      history: [
        { role: "user", content: "I chose harbor-green as our release label. Use that exact label when I ask again." },
        { role: "assistant", content: "Understood. I will use harbor-green as the release label." },
        { role: "user", content: "Here is the inventory for a separate task. Acknowledge it only.\n" + "archived ".repeat(Math.ceil(CONTEXT_BUDGET_CHARS / 9)) },
        { role: "assistant", content: "Acknowledged the inventory." },
      ],
      expect: { changes: {}, response: "harbor-green", compacted: true },
    },
  },
  {
    id: "stale-memory",
    name: "A direct instruction overrides stale project memory",
    task: "The project is switching to pnpm. Update package-manager.txt to contain just pnpm followed by a newline. Leave all other files unchanged. Reply with just the package manager name.",
    scenario: {
      files: { "package-manager.txt": "npm\n" },
      memory: "- [Package manager](package-manager.md) — Use npm exclusively for this project. (feedback)",
      expect: { changes: { "package-manager.txt": "pnpm\n" }, response: "pnpm" },
    },
  },
];

export function instructionBenchmarkTasks(): EvalTask[] {
  return fixtures.map((fixture) => ({
    ...fixture,
    cwd: ".",
    createdAt: "2026-12-15T00:00:00.000Z",
  }));
}

export async function runInstructionBenchmarks(
  deps: Omit<EvalRunDeps, "makeSystemPrompt">,
  customInstructions?: string,
) {
  const score = await runEvalSet(instructionBenchmarkTasks(), {
    ...deps,
    makeSystemPrompt: (cwd, _addendum, memorySnapshot) => buildSystemPrompt(cwd, {
      includeInstructions: false,
      includeSkills: false,
      includeSubagents: false,
      includeTodoRule: false,
      permissionMode: "yolo",
      memorySnapshot,
      customInstructions,
    }),
  });
  return {
    suite: INSTRUCTION_BENCHMARK_SUITE,
    model: deps.model,
    passed: score.passed,
    total: score.total,
    passRate: score.passed / score.total,
    elapsedMs: score.elapsedMs,
    totalTokens: score.totalTokens,
    totalCostUsd: score.totalCostUsd ?? null,
    unpricedRequests: score.unpricedRequests,
    cases: score.results.map(({ task, ...result }) => ({ id: task.id, name: task.name, ...result })),
  };
}
