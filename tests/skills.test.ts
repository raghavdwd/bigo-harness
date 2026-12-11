import { createElement } from "react";
import fs from "node:fs";
import { renderToString } from "ink";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgent } from "../src/agent/loop.js";
import type { Provider } from "../src/agent/types.js";
import { buildSystemPrompt } from "../src/prompt.js";
import { loadSkills, parseAllowedTools, type SkillDef } from "../src/skills/registry.js";
import { filterSkills, SkillsPicker } from "../src/tui/SkillsPicker.js";
import { skill } from "../src/tools/skill.js";

let home: string;
let cwd: string;
let env: NodeJS.ProcessEnv;

function writeSkill(root: string, name: string, content: string, files: Record<string, string> = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), content);
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-skills-"));
  cwd = path.join(home, "proj");
  fs.mkdirSync(cwd, { recursive: true });
  env = { HOME: home, BIGO_HOME: path.join(home, ".bigo") };

  writeSkill(path.join(home, ".bigo", "skills"), "code-review", [
    "---",
    "name: code-review",
    "description: Global review skill",
    "---",
    "GLOBAL REVIEW BODY",
  ].join("\n"));
  writeSkill(path.join(cwd, ".bigo", "skills"), "code-review", [
    "---",
    "name: code-review",
    "description: Review code for bugs and style",
    "allowed-tools: Read Grep Bash(git:*)",
    "---",
    "PROJECT REVIEW BODY MARKER",
    "See references/guide.md for details.",
  ].join("\n"), {
    "references/guide.md": "GUIDE-MARKER-CONTENT",
    "scripts/run.sh": "#!/bin/bash\necho hi\n",
  });
  writeSkill(path.join(home, ".agents", "skills"), "doc-writer", [
    "---",
    "name: doc-writer",
    "description: Writes documentation",
    "---",
    "DOC BODY",
  ].join("\n"));
  writeSkill(path.join(cwd, ".bigo", "skills"), "user-only", [
    "---",
    "name: user-only",
    "description: USERONLYDESC secret deploy flow",
    "disable-model-invocation: true",
    "---",
    "USERONLY BODY",
  ].join("\n"));
  writeSkill(path.join(cwd, ".bigo", "skills"), "no-desc", "---\nname: no-desc\n---\nno description here");
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("skill discovery", () => {
  it("loads global + project skills, project overriding by name, skipping invalid", () => {
    const skills = loadSkills(cwd, env);
    expect(skills.map((s) => s.name)).toEqual(["code-review", "doc-writer", "user-only"]);
    const review = skills.find((s) => s.name === "code-review")!;
    expect(review.description).toBe("Review code for bugs and style");
    expect(review.source).toBe("project");
    expect(review.allowedTools).toEqual(["read_file", "grep", "bash"]);
    expect(skills.find((s) => s.name === "user-only")?.disableModelInvocation).toBe(true);
  });

  it("prompt catalog lists descriptions but not bodies; user-only skills hidden", () => {
    const prompt = buildSystemPrompt(cwd, { env });
    expect(prompt).toContain("code-review: Review code for bugs and style");
    expect(prompt).not.toContain("PROJECT REVIEW BODY MARKER");
    expect(prompt).not.toContain("USERONLYDESC");
  });

  it("parses allowed-tools aliases and patterns", () => {
    expect(parseAllowedTools("Read Grep Bash(git:*) WebSearch Skill")).toEqual([
      "read_file",
      "grep",
      "bash",
      "web_search",
      "skill",
    ]);
  });
});

describe("skills picker (/skills dropdown)", () => {
  const fixture: SkillDef[] = [
    {
      name: "code-review",
      description: "Review code for bugs and style",
      dir: "/x/code-review",
      file: "/x/code-review/SKILL.md",
      source: "project",
      disableModelInvocation: false,
      userInvocable: true,
      allowedTools: [],
    },
    {
      name: "doc-writer",
      description: "Writes documentation",
      dir: "/x/doc-writer",
      file: "/x/doc-writer/SKILL.md",
      source: "global",
      disableModelInvocation: false,
      userInvocable: false,
      allowedTools: [],
    },
  ];

  it("filters by name/description", () => {
    expect(filterSkills(fixture, "review").map((s) => s.name)).toEqual(["code-review"]);
    expect(filterSkills(fixture, "documentation").map((s) => s.name)).toEqual(["doc-writer"]);
    expect(filterSkills(fixture, "")).toHaveLength(2);
  });

  it("renders all skills with source and invocation flags", () => {
    const out = renderToString(
      createElement(SkillsPicker, {
        skills: fixture,
        onSelect: () => {},
        onClose: () => {},
        width: 100,
      }),
      { columns: 100 },
    ).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    expect(out).toContain("Skills");
    expect(out).toContain("code-review");
    expect(out).toContain("doc-writer");
    expect(out).toContain("model-only");
  });
});

describe("skill tool", () => {
  it("loads SKILL.md body + resource listing without eagerly loading resources", async () => {
    const prevCwd = process.cwd();
    process.chdir(cwd);
    try {
      const out = await skill.execute({ name: "code-review" }, { cwd });
      expect(out).toContain("PROJECT REVIEW BODY MARKER");
      expect(out).toContain("references/guide.md");
      expect(out).toContain("scripts/run.sh");
      expect(out).not.toContain("GUIDE-MARKER-CONTENT");
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("loads bundled resources by relative path and rejects escapes", async () => {
    const guide = await skill.execute(
      { name: "code-review", path: "references/guide.md" },
      { cwd },
    );
    expect(guide).toContain("GUIDE-MARKER-CONTENT");
    await expect(
      skill.execute({ name: "code-review", path: "../secret.md" }, { cwd }),
    ).rejects.toThrow(/escapes/);
  });

  it("rejects unknown skills and model-invocation of user-only skills", async () => {
    await expect(skill.execute({ name: "nope" }, { cwd })).rejects.toThrow(/Unknown skill/);
    await expect(skill.execute({ name: "user-only" }, { cwd })).rejects.toThrow(
      /user-invoked only/,
    );
  });

  it("loop: model loads a skill then applies it", async () => {
    let calls = 0;
    const seen: string[] = [];
    const provider: Provider = {
      async stream(_m, messages) {
        calls++;
        seen.push(JSON.stringify(messages));
        return calls === 1
          ? {
              content: "",
              toolCalls: [
                {
                  id: "s1",
                  type: "function",
                  function: { name: "skill", arguments: JSON.stringify({ name: "code-review" }) },
                },
              ],
            }
          : { content: "applied review skill", toolCalls: [] };
      },
    };
    const prevHome = process.env.HOME;
    const prevBigo = process.env.BIGO_HOME;
    process.env.HOME = home;
    process.env.BIGO_HOME = path.join(home, ".bigo");
    try {
      const result = await runAgent({
        provider,
        model: "fake",
        cwd,
        task: "review my code",
        systemPrompt: "s",
        permission: async () => true,
      });
      expect(result.text).toBe("applied review skill");
      expect(seen[1]).toContain("PROJECT REVIEW BODY MARKER");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevBigo === undefined) delete process.env.BIGO_HOME;
      else process.env.BIGO_HOME = prevBigo;
    }
  });
});
