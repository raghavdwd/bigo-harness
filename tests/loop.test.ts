import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compactMessagesForContext, runAgent } from "../src/agent/loop.js";
import type { Message, Provider, ProviderResponse } from "../src/agent/types.js";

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

describe("context compaction", () => {
  it("truncates old tool results past the budget but keeps recent ones full", () => {
    const big = "x".repeat(5000);
    const messages: Message[] = [
      { role: "system", content: "s" },
      ...Array.from({ length: 10 }, (_, i) => ({
        role: "tool" as const,
        content: `${big}-${i}`,
        tool_call_id: `c${i}`,
        name: "read_file",
      })),
    ];
    const compacted = compactMessagesForContext(messages, 20_000);
    expect(compacted).toBeGreaterThan(0);
    // Oldest results truncated with marker; last 6 kept verbatim.
    expect(messages[1].content).toContain("truncated for context");
    expect(messages[9].content).toContain(`${big}-8`);
    expect(messages[10].content).toContain(`${big}-9`);
    const total = messages.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : 0), 0);
    // 10×5000 stayed bounded: 4 oldest truncated to ~1k, recent 6 kept full.
    expect(total).toBeLessThanOrEqual(35_000);
  });

  it("is a no-op under budget and idempotent", () => {
    const messages: Message[] = [{ role: "user", content: "hi" }];
    expect(compactMessagesForContext(messages, 20_000)).toBe(0);
    expect(messages[0].content).toBe("hi");
  });
});

describe("doom loop guard", () => {
  it("blocks the third identical tool call and feeds the error back", async () => {
    const seen: string[] = [];
    const provider: Provider = {
      async stream(_m, messages) {
        const blob = JSON.stringify(messages);
        seen.push(blob);
        if (blob.includes("Doom loop detected")) return { content: "stopped looping", toolCalls: [] };
        return {
          content: "",
          toolCalls: [
            {
              id: `c${seen.length}`,
              type: "function",
              function: {
                name: "read_file",
                arguments: JSON.stringify({ path: "missing.txt" }),
              },
            },
          ],
        };
      },
    };
    const result = await runAgent({
      ...base(),
      provider,
      task: "read it repeatedly",
      permission: async () => true,
    });
    expect(result.text).toBe("stopped looping");
    const errors = result.messages.filter(
      (m) => m.role === "tool" && typeof m.content === "string" && m.content.includes("Error in read_file"),
    );
    expect(errors).toHaveLength(2); // executed twice, blocked on third
  });
});

describe("read-before-edit enforcement", () => {
  it("blocks edit_file until the file was read this session, then allows it", async () => {
    fs.writeFileSync(path.join(dir, "seed.txt"), "a\n");
    const toolCall = (id: string, name: string, args: unknown) => ({
      content: "",
      toolCalls: [
        { id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } },
      ],
    });
    const provider = new FakeProvider([
      toolCall("c1", "edit_file", { path: "seed.txt", oldString: "a", newString: "b" }),
      toolCall("c2", "read_file", { path: "seed.txt" }),
      toolCall("c3", "edit_file", { path: "seed.txt", oldString: "a", newString: "b" }),
      { content: "edited", toolCalls: [] },
    ]);
    const result = await runAgent({
      ...base(),
      provider,
      task: "edit seed",
      permission: async () => true,
      readFiles: new Set(),
    });
    expect(result.text).toBe("edited");
    const firstTool = result.messages.find((m) => m.role === "tool");
    expect(firstTool?.content).toContain("requires reading seed.txt first");
    expect(fs.readFileSync(path.join(dir, "seed.txt"), "utf8")).toBe("b\n");
  });

  it("formats schema errors instructively instead of dumping Zod JSON", async () => {
    const seen: string[] = [];
    let calls = 0;
    const provider: Provider = {
      async stream(_m, messages) {
        calls++;
        seen.push(JSON.stringify(messages));
        return calls === 1
          ? {
              content: "",
              toolCalls: [
                {
                  id: "c1",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":123}' },
                },
              ],
            }
          : { content: "recovered", toolCalls: [] };
      },
    };
    const result = await runAgent({
      ...base(),
      provider,
      task: "read it",
      permission: async () => true,
    });
    expect(result.text).toBe("recovered");
    expect(seen[1]).toContain("Invalid arguments for read_file");
    expect(seen[1]).toContain("path:");
    expect(seen[1]).not.toContain('"code"');
  });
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
