import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Provider } from "../src/agent/types.js";
import { appendEpisode, episodesFile, loadEpisodes } from "../src/learning/episodes.js";
import {
  clearMemory,
  forgetMemory,
  loadMemoryIndex,
  memoryIndexForPrompt,
  parseReflectionOutput,
  saveLessons,
} from "../src/learning/memory.js";
import { buildToolSummary, reflectAndSave } from "../src/learning/reflection.js";
import { buildSystemPrompt } from "../src/prompt.js";
import { runAgent } from "../src/agent/loop.js";
import { buildLearnSkillTask, buildRefineSkillTask } from "../src/learning/distill.js";
import { loadSkills } from "../src/skills/registry.js";
import {
  curateEvalTasks,
  loadEvalTasks,
  runEvalSet,
  type EvalScore,
  type EvalTask,
} from "../src/learning/evals.js";
import {
  chooseWinner,
  optimizePrompts,
  parseVariants,
  type PromptCandidate,
} from "../src/learning/optimize.js";
import {
  getActivePromptVersion,
  listPromptVersions,
  loadActivePromptAddendum,
  rollbackPrompt,
  savePromptVersion,
} from "../src/learning/prompts.js";
import { formatStatsTable, suggestModelForProvider, summarizeModelStats } from "../src/learning/routing.js";
import type { EpisodeRecord } from "../src/learning/episodes.js";

let home: string;
let cwd: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-learn-"));
  cwd = path.join(home, "proj");
  fs.mkdirSync(cwd, { recursive: true });
  env = { HOME: home, BIGO_HOME: path.join(home, ".bigo") };
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("memory store", () => {
  it("keeps the session prefix stable while new project files and lessons are saved", () => {
    saveLessons([{ type: "feedback", title: "Original", lesson: "Original durable lesson" }], cwd, env);
    const memorySnapshot = memoryIndexForPrompt(cwd, env);
    const prefix = buildSystemPrompt(cwd, { env, memorySnapshot });

    fs.writeFileSync(path.join(cwd, "README.md"), "Unrelated file update");
    fs.writeFileSync(path.join(cwd, "new-file.ts"), "export {};");
    saveLessons([{ type: "feedback", title: "New", lesson: "New durable lesson" }], cwd, env);

    expect(prefix).toContain("Original durable lesson");
    expect(buildSystemPrompt(cwd, { env, memorySnapshot })).toBe(prefix);
    expect(buildSystemPrompt(cwd, { env, memorySnapshot: memoryIndexForPrompt(cwd, env) })).toContain("New durable lesson");
    expect(buildSystemPrompt(cwd, { env, memorySnapshot: "" })).not.toContain("Original durable lesson");
  });
  it("saves lessons newest-first, dedupes, and loads into the prompt", () => {
    expect(
      saveLessons([{ type: "feedback", title: "Testing", lesson: "Always run npm test before finishing" }], cwd, env),
    ).toBe(1);
    expect(
      saveLessons([{ type: "feedback", title: "Testing", lesson: "Always run npm test before finishing" }], cwd, env),
    ).toBe(0);

    const index = loadMemoryIndex(cwd, env);
    expect(index).toContain("Always run npm test before finishing");
    expect(index).toContain("(feedback)");

    const prompt = buildSystemPrompt(cwd, { env, customInstructions: "CUSTOM-LAYER" });
    expect(prompt).toContain("<memory");
    expect(prompt).toContain("Always run npm test before finishing");
    expect(prompt.indexOf("CUSTOM-LAYER")).toBeGreaterThan(prompt.indexOf("Always run npm test"));
    expect(buildSystemPrompt(cwd, { env, includeMemory: false })).not.toContain("<memory");
  });

  it("makes room for user corrections and saves corrections that overlap older wording", () => {
    saveLessons([{ type: "feedback", title: "Replies", lesson: "Do not use detailed replies" }], cwd, env);
    saveLessons([{ type: "project", title: "Build", lesson: "something ".repeat(300) }], cwd, env);
    expect(saveLessons([{ type: "feedback", title: "Replies", lesson: "Use detailed replies" }], cwd, env)).toBe(1);
    const memory = memoryIndexForPrompt(cwd, env, 180);
    expect(memory.indexOf("Use detailed replies")).toBeLessThan(memory.indexOf("Do not use detailed replies"));
    expect(memory).not.toContain("something");
    expect(memory.length).toBeLessThanOrEqual(180);
  });

  it("forget removes matching entries and their topic files; clear wipes all", () => {
    saveLessons(
      [
        { type: "feedback", title: "Testing", lesson: "Always run npm test" },
        { type: "project", title: "Deploy", lesson: "Deploys go through staging first" },
      ],
      cwd,
      env,
    );
    expect(forgetMemory("npm test", cwd, env)).toBe(1);
    expect(loadMemoryIndex(cwd, env)).not.toContain("npm test");
    expect(loadMemoryIndex(cwd, env)).toContain("staging");
    expect(clearMemory(cwd, env)).toBeGreaterThan(0);
    expect(loadMemoryIndex(cwd, env)).toBe("");
  });
});

describe("reflection parsing", () => {
  it("parses typed lesson lines, ignores NONE/invalid, caps at 3", () => {
    expect(parseReflectionOutput("NONE")).toEqual([]);
    expect(
      parseReflectionOutput(
        [
          "feedback | Testing | Always run npm test",
          "- project | Deploy | Staging first, then prod",
          "bogus | Nope | invalid type",
          "user | Role | Prefers pnpm",
          "reference | Tracker | Issues live in_linear",
        ].join("\n"),
      ),
    ).toEqual([
      { type: "feedback", title: "Testing", lesson: "Always run npm test" },
      { type: "project", title: "Deploy", lesson: "Staging first, then prod" },
      { type: "user", title: "Role", lesson: "Prefers pnpm" },
    ]);
  });

  it("reflectAndSave persists parsed lessons and dedupes on repeat", async () => {
    const provider: Provider = {
      async stream(_m, messages, _tools, onText) {
        expect(messages[1].content).toContain(JSON.stringify(["fix it", "Always run npm test before finishing"]));
        onText("feedback | Testing | Always run npm test before finishing\n");
        return { content: "", toolCalls: [] };
      },
    };
    const opts = {
      provider,
      model: "fake",
      cwd,
      userInputs: ["fix it", "Always run npm test before finishing"],
      resultText: "done, tests pass",
      toolSummary: buildToolSummary([
        { role: "tool", content: "ok", tool_call_id: "1", name: "bash" },
      ]),
      env,
    };
    expect(await reflectAndSave(opts)).toBe(1);
    expect(await reflectAndSave(opts)).toBe(0);
    expect(loadMemoryIndex(cwd, env)).toContain("Always run npm test before finishing");
  });
});

describe("episode log", () => {
  it("appends and loads records with truncated task previews", () => {
    appendEpisode(
      {
        sessionId: "s1",
        taskPreview: "fix   the\nthing",
        toolsUsed: ["read_file", "bash"],
        outcome: "completed",
        promptTokens: 10,
        completionTokens: 5,
        provider: "openrouter",
        model: "m1",
        permissionMode: "ask",
      },
      cwd,
      env,
    );
    const episodes = loadEpisodes(cwd, env);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]).toMatchObject({
      sessionId: "s1",
      taskPreview: "fix the thing",
      toolsUsed: ["read_file", "bash"],
      outcome: "completed",
      permissionMode: "ask",
    });
    expect(fs.existsSync(episodesFile(cwd, env))).toBe(true);
  });
});

describe("skill distillation (phase 2)", () => {
  const episode = (outcome: "completed" | "error", taskPreview: string) =>
    ({
      ts: "2026-01-01T00:00:00.000Z",
      cwd,
      taskPreview,
      toolsUsed: ["bash"],
      outcome,
      promptTokens: 10,
      completionTokens: 5,
    }) as const;

  it("learn task uses only successful episodes and pins the skill format", () => {
    const task = buildLearnSkillTask([
      episode("completed", "run the test suite"),
      episode("error", "secret failed task"),
    ]);
    expect(task).toContain("run the test suite");
    expect(task).not.toContain("secret failed task");
    expect(task).toContain(".bigo/skills/<kebab-slug>/");
    expect(task).toContain("Do not modify any other file");
  });

  it("refine task targets the skill file with a minimal-edit constraint", () => {
    const def = {
      name: "code-review",
      description: "Review code",
      dir: path.join(cwd, ".bigo", "skills", "code-review"),
      file: path.join(cwd, ".bigo", "skills", "code-review", "SKILL.md"),
      source: "project" as const,
      disableModelInvocation: false,
      userInvocable: true,
      allowedTools: [],
    };
    const task = buildRefineSkillTask(def, [episode("error", "review missed auth bug")]);
    expect(task).toContain(def.file);
    expect(task).toContain("minimal, evidence-backed edits");
    expect(task).toContain("review missed auth bug");
  });

  it("agent writes a skill that the registry then discovers", async () => {
    const skillContent = [
      "---",
      "name: code-review",
      "description: Review code for bugs and style",
      "---",
      "",
      "1. Run the tests.",
      "2. Review the diff.",
    ].join("\n");
    let calls = 0;
    const provider: Provider = {
      async stream() {
        calls++;
        return calls === 1
          ? {
              content: "",
              toolCalls: [
                {
                  id: "w1",
                  type: "function" as const,
                  function: {
                    name: "write_file",
                    arguments: JSON.stringify({
                      path: ".bigo/skills/code-review/SKILL.md",
                      content: skillContent,
                    }),
                  },
                },
              ],
            }
          : { content: "created skill", toolCalls: [] };
      },
    };
    const result = await runAgent({
      provider,
      model: "fake",
      cwd,
      task: buildLearnSkillTask([episode("completed", "reviewed a diff")]),
      systemPrompt: "s",
      permission: async () => true,
      readFiles: new Set(),
    });
    expect(result.text).toBe("created skill");
    const skills = loadSkills(cwd, env);
    expect(skills.find((s) => s.name === "code-review")?.description).toBe(
      "Review code for bugs and style",
    );
  });
});

describe("prompt optimization (phase 3)", () => {
  it("versions prompts per project with rollback and no cross-project leakage", () => {
    const other = path.join(home, "other-proj");
    fs.mkdirSync(path.join(cwd, ".git"));
    fs.mkdirSync(path.join(other, ".git"), { recursive: true });
    expect(savePromptVersion("Always verify with tests", cwd, env)).toBe(1);
    expect(savePromptVersion("Second addendum with more rules", cwd, env)).toBe(2);
    expect(listPromptVersions(cwd, env)).toEqual([1, 2]);
    expect(getActivePromptVersion(cwd, env)).toBe(2);
    expect(loadActivePromptAddendum(cwd, env)).toContain("Second addendum");
    // The other project must not inherit this project's optimized prompt.
    expect(loadActivePromptAddendum(other, env)).toBe("");
    expect(rollbackPrompt(cwd, env)).toBe(1);
    expect(loadActivePromptAddendum(cwd, env)).toContain("Always verify with tests");
    expect(rollbackPrompt(cwd, env)).toBe(0);
    expect(loadActivePromptAddendum(cwd, env)).toBe("");
  });

  it("promptAddendum loads into the system prompt below custom instructions", () => {
    const prompt = buildSystemPrompt(cwd, {
      env,
      promptAddendum: "OPTIMIZED-RULE",
      customInstructions: "CUSTOM-LAYER",
    });
    expect(prompt).toContain("<optimized_prompt");
    expect(prompt).toContain("OPTIMIZED-RULE");
    expect(prompt.indexOf("CUSTOM-LAYER")).toBeGreaterThan(prompt.indexOf("OPTIMIZED-RULE"));
  });

  it("curates deduped eval tasks from recent successful episodes only", () => {
    const ep = (taskPreview: string, outcome: EpisodeRecord["outcome"]) =>
      appendEpisode(
        {
          sessionId: "s",
          taskPreview,
          toolsUsed: ["bash"],
          outcome,
          promptTokens: 1,
          completionTokens: 1,
          provider: "p",
          model: "m",
        },
        cwd,
        env,
      );
    ep("oldest task", "completed");
    ep("failed task", "error");
    ep("newest task", "completed");
    ep("newest task", "completed");
    expect(curateEvalTasks(cwd, env, 5)).toBe(2);
    expect(curateEvalTasks(cwd, env, 5)).toBe(0);
    const tasks = loadEvalTasks(cwd, env);
    expect(tasks.map((t) => t.task)).toEqual(["oldest task", "newest task"]);
    expect(tasks.every((t) => t.cwd === cwd)).toBe(true);
  });

  it("parseVariants splits, trims fences, filters short text, caps count/chars", () => {
    const raw = [
      "```\nFirst candidate addendum text here\n```",
      "===VARIANT===",
      "short",
      "===VARIANT===",
      "Second candidate addendum text here",
      "===VARIANT===",
      "Third candidate addendum text here",
      "===VARIANT===",
      "Fourth candidate addendum text here",
    ].join("\n");
    expect(parseVariants(raw)).toEqual([
      "First candidate addendum text here",
      "Second candidate addendum text here",
      "Third candidate addendum text here",
    ]);
    const long = "x".repeat(2000);
    expect(parseVariants(long)[0].length).toBeLessThanOrEqual(1501);
  });

  it("chooseWinner requires beating baseline passes, ties broken by tokens", () => {
    const score = (passed: number, totalTokens: number): EvalScore =>
      ({ total: 3, passed, totalTokens, results: [] }) as EvalScore;
    const cand = (passed: number, totalTokens: number): PromptCandidate =>
      ({ text: `c${passed}-${totalTokens}`, score: score(passed, totalTokens) });
    expect(chooseWinner(score(1, 100), [cand(1, 200)])).toBeNull();
    expect(chooseWinner(score(1, 100), [cand(1, 50)])?.text).toBe("c1-50");
    expect(chooseWinner(score(1, 100), [cand(1, 50), cand(2, 999)])?.text).toBe("c2-999");
    expect(chooseWinner(score(2, 100), [cand(1, 10)])).toBeNull();
  });

  it("optimizePrompts scores in sandboxed copies and picks the eval winner", async () => {
    fs.writeFileSync(path.join(cwd, "seed.txt"), "seed");
    const task: EvalTask = {
      id: "t1",
      name: "make-marker",
      task: "create marker.txt",
      cwd,
      check: "test -f marker.txt",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const provider: Provider = {
      async stream(_m, msgs, _tools, onText) {
        const system = typeof msgs[0]?.content === "string" ? msgs[0].content : "";
        if (system.includes("optimize a coding agent's system prompt")) {
          onText("WINS always create marker.txt before finishing\n===VARIANT===\nGeneric candidate addendum with enough length\n");
          return { content: "", toolCalls: [] };
        }
        if (msgs.some((m) => m.role === "tool")) return { content: "done", toolCalls: [] };
        if (system.includes("WINS")) {
          return {
            content: "",
            toolCalls: [
              {
                id: "w1",
                type: "function" as const,
                function: {
                  name: "write_file",
                  arguments: JSON.stringify({ path: "marker.txt", content: "x" }),
                },
              },
            ],
          };
        }
        return { content: "nothing done", toolCalls: [] };
      },
    };
    const result = await optimizePrompts({
      tasks: [task],
      provider,
      model: "fake",
      makeSystemPrompt: (snapshotCwd, addendum) =>
        `BASE in ${snapshotCwd} ${addendum ?? ""}`,
    });
    expect(result.baseline.passed).toBe(0);
    expect(result.candidates).toHaveLength(2);
    expect(result.winner?.text).toContain("WINS");
    expect(result.winner?.score.passed).toBe(1);
    // Sandbox copies are cleaned up: the real project must be untouched.
    expect(fs.existsSync(path.join(cwd, "marker.txt"))).toBe(false);
  });

  it("runEvalSet without a check passes only clean completions", async () => {
    const task: EvalTask = {
      id: "t2",
      name: "plain",
      task: "say hi",
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const provider: Provider = {
      async stream() {
        return { content: "hi", toolCalls: [] };
      },
    };
    const score = await runEvalSet([task], {
      provider,
      model: "fake",
      makeSystemPrompt: () => "BASE",
    });
    expect(score.passed).toBe(1);
  });
});

describe("model routing stats", () => {
  const ep = (provider: string, model: string, outcome: EpisodeRecord["outcome"], tokens = 100, costUsd?: number): EpisodeRecord =>
    ({
      ts: "2026-01-01T00:00:00.000Z",
      cwd,
      taskPreview: "t",
      toolsUsed: [],
      outcome,
      promptTokens: tokens,
      completionTokens: 0,
      provider,
      model,
      ...(costUsd !== undefined ? { costUsd } : {}),
    }) as EpisodeRecord;

  it("summarizes success rates and suggests the best-history model per provider", () => {
    const episodes = [
      ep("openai", "gpt-good", "completed", 100, 0.01),
      ep("openai", "gpt-good", "completed", 100, 0.01),
      ep("openai", "gpt-good", "error", 100, 0.01),
      ep("openai", "gpt-cheap", "completed", 50, 0.001),
      ep("openai", "gpt-flaky", "completed", 10),
      ep("openai", "gpt-flaky", "error", 10),
      ep("openai", "gpt-flaky", "error", 10),
    ];
    const good = summarizeModelStats(episodes).find((s) => s.model === "gpt-good");
    expect(good).toMatchObject({ runs: 3, successes: 2, totalTokens: 300 });
    expect(good?.avgCostUsd).toBeCloseTo(0.01);
    // gpt-cheap has 1 run (<2) so it is not suggested; gpt-good wins on history.
    expect(suggestModelForProvider(episodes, "openai")).toBe("gpt-good");
    expect(suggestModelForProvider(episodes, "groq")).toBeUndefined();
    expect(formatStatsTable(episodes)).toContain("openai/gpt-good: 2/3 completed (67%)");
    expect(formatStatsTable([])).toContain("no episodes");
  });
});
