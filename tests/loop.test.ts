import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgent } from "../src/agent/loop.js";
import type { Provider, ProviderResponse } from "../src/agent/types.js";

class FakeProvider implements Provider {
  constructor(private queue: ProviderResponse[]) {}
  async stream(_model: string, _messages: never, _tools: never, onText: (d: string) => void) {
    const next = this.queue.shift();
    if (!next) throw new Error("FakeProvider queue exhausted");
    if (next.content) onText(next.content);
    return next;
  }
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-loop-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const base = () => ({
  model: "fake",
  cwd: dir,
  systemPrompt: "test system prompt",
});

describe("agent loop (mock provider, no API key)", () => {
  it("executes a write_file tool call end-to-end", async () => {
    const provider = new FakeProvider([
      {
        content: "",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({ path: "hello.txt", content: "hi there" }),
            },
          },
        ],
      },
      { content: "done", toolCalls: [] },
    ]);

    const result = await runAgent({
      ...base(),
      provider,
      task: "create hello.txt",
      permission: async () => true,
    });

    expect(result.text).toBe("done");
    expect(fs.readFileSync(path.join(dir, "hello.txt"), "utf8")).toBe("hi there");
  });

  it("feeds permission denial back to the model instead of writing", async () => {
    const provider = new FakeProvider([
      {
        content: "",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({ path: "nope.txt", content: "x" }),
            },
          },
        ],
      },
      { content: "understood, skipping", toolCalls: [] },
    ]);

    const result = await runAgent({
      ...base(),
      provider,
      task: "try to write",
      permission: async () => false,
    });

    expect(result.text).toBe("understood, skipping");
    expect(fs.existsSync(path.join(dir, "nope.txt"))).toBe(false);
  });

  it("recovers from an unknown tool call", async () => {
    const provider = new FakeProvider([
      {
        content: "",
        toolCalls: [
          { id: "c1", type: "function", function: { name: "fly_to_moon", arguments: "{}" } },
        ],
      },
      { content: "cannot do that", toolCalls: [] },
    ]);

    const result = await runAgent({
      ...base(),
      provider,
      task: "fly",
      permission: async () => true,
    });
    expect(result.text).toBe("cannot do that");
  });
});
