import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  compactSession,
  compactionBoundary,
  estimatePromptTokens,
  makeSummaryMessage,
} from "../src/agent/compact.js";
import { runAgent } from "../src/agent/loop.js";
import type { Message, ProviderMessage } from "../src/agent/types.js";
import { SessionStore } from "../src/session.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-compact-"));
  process.env.BIGO_HOME = dir;
});
afterEach(() => {
  delete process.env.BIGO_HOME;
  fs.rmSync(dir, { recursive: true, force: true });
});

const spam = (n: number) => ({ role: "user" as const, content: "x".repeat(n) });

describe("compactionBoundary", () => {
  it("keeps a recent tail within budget and summarizes the rest", () => {
    const msgs = [spam(100), spam(100), spam(100)];
    expect(compactionBoundary(msgs, 150)).toBe(2);
    expect(compactionBoundary(msgs, 10_000)).toBe(0);
  });

  it("never splits an assistant tool call from its tool results", () => {
    const call = (id: string): Message => ({
      role: "assistant",
      content: null,
      tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }],
    });
    const result = (id: string, n: number): Message => ({ role: "tool", content: "x".repeat(n), tool_call_id: id, name: "read_file" });
    const single: Message[] = [spam(100), call("c1"), result("c1", 200), spam(100)];
    expect(compactionBoundary(single, 300)).toBe(1);
    const parallelAssistant: Message = {
      role: "assistant",
      content: null,
      tool_calls: ["c1", "c2"].map((id) => ({ id, type: "function" as const, function: { name: "read_file", arguments: "{}" } })),
    };
    const parallel: Message[] = [spam(100), parallelAssistant, result("c1", 200), result("c2", 200), spam(100)];
    expect(compactionBoundary(parallel, 499)).toBe(1);
  });

  it("estimatePromptTokens divides chars by 4", () => {
    expect(estimatePromptTokens([spam(400)])).toBe(100);
  });

  it("makeSummaryMessage pins the summary marker", () => {
    const m = makeSummaryMessage("did things");
    expect(m.role).toBe("user");
    expect(m.content).toContain("conversation summary");
    expect(m.content).toContain("did things");
  });
});

describe("compactSession", () => {
  it("compacts persisted context and keeps full text in loadMessages", async () => {
    const session = new SessionStore("compact-test");
    for (let i = 0; i < 5; i++) session.appendMessage(spam(30_000));
    session.appendMessage({ role: "user", content: "final question" });
    const provider = {
      stream: async () => ({
        content: "summary text",
        toolCalls: [],
        usage: { promptTokens: 100, completionTokens: 20 },
      }),
    };
    const result = await compactSession(session, { provider: provider as never, model: "fake" });
    expect(result).not.toBeNull();
    expect(result!.savedChars).toBeGreaterThan(80_000);
    const ctx = session.loadContextMessages();
    expect(ctx[0].content).toContain("conversation summary");
    expect(ctx.at(-1)?.content).toBe("final question");
    // Full transcript untouched for display/search.
    expect(session.loadMessages().length).toBeGreaterThan(ctx.length);
  });

  it("returns null when the context is small", async () => {
    const session = new SessionStore("compact-small");
    session.appendMessage({ role: "user", content: "hi" });
    const provider = { stream: async () => ({ content: "s", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } }) };
    expect(await compactSession(session, { provider: provider as never, model: "fake" })).toBeNull();
  });
});

describe("volatile section", () => {
  it("reaches the provider each step but is never persisted", async () => {
    const seen: ProviderMessage[][] = [];
    const provider = {
      stream: async (_m: string, messages: ProviderMessage[]) => {
        seen.push(messages.map((m) => ({ ...m })));
        return {
          content: "done",
          toolCalls: [],
          usage: { promptTokens: 42, completionTokens: 3 },
        };
      },
    };
    let volatile = "<todos>step 1</todos>";
    const session = new SessionStore("volatile-test");
    const result = await runAgent({
      provider: provider as never,
      model: "fake",
      cwd: dir,
      task: "go",
      systemPrompt: "stable system",
      getVolatileSection: () => volatile,
      permission: async () => false,
      session,
    });
    expect(seen[0].at(-1)?.content).toContain("<todos>step 1</todos>");
    expect(result.messages.at(-1)?.content).not.toContain("<todos>");
    expect(session.loadMessages().some((m) => typeof m.content === "string" && m.content.includes("<todos>"))).toBe(false);
    expect(result.lastPromptTokens).toBe(42);
    volatile = "<todos>step 2</todos>";
  });
});
