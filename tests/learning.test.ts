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
  parseReflectionOutput,
  saveLessons,
} from "../src/learning/memory.js";
import { buildToolSummary, reflectAndSave } from "../src/learning/reflection.js";
import { buildSystemPrompt } from "../src/prompt.js";
import { runAgent } from "../src/agent/loop.js";
import { buildLearnSkillTask, buildRefineSkillTask } from "../src/learning/distill.js";
import { loadSkills } from "../src/skills/registry.js";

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
      async stream(_m, _msgs, _tools, onText) {
        onText("feedback | Testing | Always run npm test before finishing\n");
        return { content: "", toolCalls: [] };
      },
    };
    const opts = {
      provider,
      model: "fake",
      cwd,
      task: "fix it",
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
