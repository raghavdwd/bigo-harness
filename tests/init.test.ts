import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgent } from "../src/agent/loop.js";
import type { Provider, ProviderResponse } from "../src/agent/types.js";
import { buildInitTask, getInitFilePath, hasInitFile } from "../src/init.js";
import { buildSystemPrompt } from "../src/prompt.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-init-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

class FakeProvider implements Provider {
  constructor(private queue: ProviderResponse[]) {}
  async stream(_m: string, _msgs: never, _t: never, onText: (d: string) => void) {
    const next = this.queue.shift();
    if (!next) throw new Error("queue exhausted");
    if (next.content) onText(next.content);
    return next;
  }
}

describe("init task", () => {
  it("instructs exploration, section structure, and write-only-AGENTS.md", () => {
    const task = buildInitTask();
    expect(task).toContain("AGENTS.md");
    expect(task).toContain("Do not modify any other file");
    for (const section of ["Project overview", "Tech stack", "Commands", "Architecture", "Code style", "Testing", "Gotchas"]) {
      expect(task).toContain(section);
    }
    expect(task).toContain("read_file");
  });

  it("detects an existing AGENTS.md", () => {
    expect(hasInitFile(dir)).toBe(false);
    expect(getInitFilePath(dir)).toBe(path.join(dir, "AGENTS.md"));
    fs.writeFileSync(getInitFilePath(dir), "# mine");
    expect(hasInitFile(dir)).toBe(true);
  });

  it("agent writes AGENTS.md end-to-end and later prompts pick it up", async () => {
    const provider = new FakeProvider([
      {
        content: "",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({
                path: "AGENTS.md",
                content: "# Demo\n\n## Commands\n\nnpm test\n",
              }),
            },
          },
        ],
      },
      { content: "Created AGENTS.md", toolCalls: [] },
    ]);

    const result = await runAgent({
      provider,
      model: "fake",
      cwd: dir,
      task: buildInitTask(),
      systemPrompt: "test",
      permission: async () => true,
    });

    expect(result.text).toBe("Created AGENTS.md");
    expect(hasInitFile(dir)).toBe(true);

    const prompt = buildSystemPrompt(dir, { env: { HOME: dir, BIGO_HOME: path.join(dir, ".bigo") } });
    expect(prompt).toContain("## Commands");
    expect(prompt).toContain("npm test");
  });
});
