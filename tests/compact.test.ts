import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  compactSession,
  compactionBoundary,
  estimatePromptTokens,
  makeSummaryMessage,
  mechanicalSummary,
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

  it("leaves the saved context intact when compaction is cancelled", async () => {
    const session = new SessionStore("compact-cancel");
    const message = spam(100);
    session.appendMessage(message);
    const controller = new AbortController();
    const result = await compactSession(session, {
      provider: {
        async stream() {
          controller.abort();
          throw new Error("aborted");
        },
      },
      model: "fake",
      keepRecentChars: 0,
      signal: controller.signal,
    });
    expect(result).toBeNull();
    expect(session.loadContextMessages()).toEqual([message]);
  });
});

it("preserves recent multiline user instructions when summarization falls back to excerpts", () => {
  const summary = mechanicalSummary([
    makeSummaryMessage("Keep the API compatible."),
    ...Array.from({ length: 100 }, () => ({ role: "assistant" as const, content: "working".repeat(100) })),
    { role: "user", content: "Please revise the output.\nUse JSON only." },
    { role: "user", content: "<bash_notification>test complete</bash_notification>" },
  ]);
  expect(summary.split("Recent activity:")[0]).toContain("Please revise the output.\nUse JSON only.");
  expect(summary.split("Recent activity:")[0]).not.toContain("bash_notification");
  expect(summary).toContain("Keep the API compatible.");
});

it("keeps an oversized current request verbatim when automatically compacting history", async () => {
  const session = new SessionStore("compaction-current-task");
  for (let i = 0; i < 5; i++) session.appendMessage(spam(30_000));
  const task = "Work on this\n" + "x".repeat(85_000) + "\nKeep the public API.";
  const seen: ProviderMessage[][] = [];
  const result = await runAgent({
    provider: {
      async stream(_model, messages) {
        seen.push(messages.slice());
        return { content: "done", toolCalls: [] };
      },
    },
    model: "fake",
    cwd: dir,
    task,
    systemPrompt: "system",
    permission: async () => true,
    session,
  });
  expect(seen).toHaveLength(2);
  expect(seen[0].some((message) => message.content === task)).toBe(false);
  expect(seen[1].some((message) => message.content === task)).toBe(true);
  expect(result.turnMessages.map((message) => message.content)).toEqual([task, "done"]);
  expect(session.loadContextMessages().some((message) => message.content === task)).toBe(true);
});

it("does not auto-compact below 80% of a known large window, even above the legacy budget", async () => {
  const session = new SessionStore("compaction-window-below");
  for (let i = 0; i < 5; i++) session.appendMessage(spam(30_000));
  const seen: ProviderMessage[][] = [];
  const compactionEvents: boolean[] = [];
  const result = await runAgent({
    provider: {
      async stream(_model, messages) {
        seen.push(messages.slice());
        return { content: "done", toolCalls: [] };
      },
    },
    model: "fake",
    cwd: dir,
    task: "follow up",
    systemPrompt: "system",
    permission: async () => true,
    session,
    contextWindowTokens: 1_000_000,
    onCompaction: (active) => compactionEvents.push(active),
  });
  expect(result.text).toContain("done");
  expect(compactionEvents).not.toContain(true);
  expect(seen).toHaveLength(1);
  expect(seen[0].some((message) => message.content === "x".repeat(30_000))).toBe(true);
});

it("resolves the window from the provider when the caller omits it", async () => {
  const session = new SessionStore("compaction-window-lazy");
  for (let i = 0; i < 5; i++) session.appendMessage(spam(30_000));
  const compactionEvents: boolean[] = [];
  let listModelsCalls = 0;
  const result = await runAgent({
    provider: {
      async stream() {
        return { content: "done", toolCalls: [] };
      },
      async listModels() {
        listModelsCalls++;
        return [{ id: "fake", contextLength: 1_000_000 }];
      },
    },
    model: "fake",
    cwd: dir,
    task: "follow up",
    systemPrompt: "system",
    permission: async () => true,
    session,
    onCompaction: (active) => compactionEvents.push(active),
  });
  expect(result.text).toContain("done");
  expect(listModelsCalls).toBe(1);
  expect(compactionEvents).not.toContain(true);
});

it("uses an assumed window when listModels yields no context length", async () => {
  const session = new SessionStore("compaction-window-assumed");
  for (let i = 0; i < 5; i++) session.appendMessage(spam(30_000));
  const compactionEvents: boolean[] = [];
  const result = await runAgent({
    provider: {
      async stream() {
        return { content: "done", toolCalls: [] };
      },
      async listModels() {
        return [{ id: "fake" }];
      },
    },
    model: "fake",
    cwd: dir,
    task: "follow up",
    systemPrompt: "system",
    permission: async () => true,
    session,
    onCompaction: (active) => compactionEvents.push(active),
  });
  expect(result.text).toContain("done");
  expect(compactionEvents).not.toContain(true);
});

it("does not compact when provider-reported tokens are below 80%, even if chars/4 overstates", async () => {
  const session = new SessionStore("compaction-reported-below");
  for (let i = 0; i < 12; i++) session.appendMessage(spam(30_000));
  const seen: ProviderMessage[][] = [];
  const compactionEvents: boolean[] = [];
  const result = await runAgent({
    provider: {
      async stream(_model, messages) {
        seen.push(messages.slice());
        return { content: "done", toolCalls: [] };
      },
    },
    model: "fake",
    cwd: dir,
    task: "follow up",
    systemPrompt: "system",
    permission: async () => true,
    session,
    contextWindowTokens: 100_000,
    lastPromptTokens: 9_000,
    onCompaction: (active) => compactionEvents.push(active),
  });
  expect(result.text).toContain("done");
  expect(compactionEvents).not.toContain(true);
  expect(seen).toHaveLength(1);
  expect(seen[0].some((message) => message.content === "x".repeat(30_000))).toBe(true);
});

it("compacts when provider-reported tokens pass 80%, even if chars/4 understates", async () => {
  const session = new SessionStore("compaction-reported-above");
  for (let i = 0; i < 5; i++) session.appendMessage(spam(30_000));
  const seen: ProviderMessage[][] = [];
  const compactionEvents: boolean[] = [];
  const result = await runAgent({
    provider: {
      async stream(_model, messages) {
        seen.push(messages.slice());
        const summarizing = messages.some((m) => m.content === "Summarize the preceding conversation.");
        return { content: summarizing ? "compact summary" : "done", toolCalls: [] };
      },
    },
    model: "fake",
    cwd: dir,
    task: "follow up",
    systemPrompt: "system",
    permission: async () => true,
    session,
    contextWindowTokens: 50_000,
    lastPromptTokens: 45_000,
    onCompaction: (active) => compactionEvents.push(active),
  });
  expect(result.text).toContain("done");
  expect(compactionEvents).toContain(true);
  const mainCall = seen[seen.length - 1];
  expect(mainCall.some((message) => typeof message.content === "string" && message.content.includes("compact summary"))).toBe(true);
});

it("seeds the reported-token gate from session usage on resume", async () => {
  const session = new SessionStore("compaction-reported-resume");
  for (let i = 0; i < 12; i++) session.appendMessage(spam(30_000));
  session.appendUsage({ promptTokens: 9000, completionTokens: 10, lastPromptTokens: 9000 });
  const compactionEvents: boolean[] = [];
  const result = await runAgent({
    provider: {
      async stream() {
        return { content: "done", toolCalls: [] };
      },
    },
    model: "fake",
    cwd: dir,
    task: "follow up",
    systemPrompt: "system",
    permission: async () => true,
    session,
    contextWindowTokens: 100_000,
    onCompaction: (active) => compactionEvents.push(active),
  });
  expect(result.text).toContain("done");
  expect(compactionEvents).not.toContain(true);
});

it("does not compact at 95k reported tokens when the window is unresolved", async () => {
  const session = new SessionStore("compaction-reported-95k-unknown-window");
  for (let i = 0; i < 12; i++) session.appendMessage(spam(30_000));
  const compactionEvents: boolean[] = [];
  const result = await runAgent({
    provider: {
      async stream() {
        return { content: "done", toolCalls: [] };
      },
    },
    model: "fake",
    cwd: dir,
    task: "follow up",
    systemPrompt: "system",
    permission: async () => true,
    session,
    lastPromptTokens: 95_000,
    onCompaction: (active) => compactionEvents.push(active),
  });
  expect(result.text).toContain("done");
  expect(compactionEvents).not.toContain(true);
});

it("does not compact at 95k/1.0M reported fill even if chars are large", async () => {
  const session = new SessionStore("compaction-reported-95k-1m");
  for (let i = 0; i < 12; i++) session.appendMessage(spam(30_000));
  const compactionEvents: boolean[] = [];
  const result = await runAgent({
    provider: {
      async stream() {
        return { content: "done", toolCalls: [] };
      },
    },
    model: "fake",
    cwd: dir,
    task: "follow up",
    systemPrompt: "system",
    permission: async () => true,
    session,
    contextWindowTokens: 1_000_000,
    lastPromptTokens: 95_000,
    onCompaction: (active) => compactionEvents.push(active),
  });
  expect(result.text).toContain("done");
  expect(compactionEvents).not.toContain(true);
});

it("auto-compacts once the prompt passes 80% of a known window", async () => {
  const session = new SessionStore("compaction-window-above");
  for (let i = 0; i < 6; i++) session.appendMessage(spam(30_000));
  const seen: ProviderMessage[][] = [];
  const compactionEvents: boolean[] = [];
  const result = await runAgent({
    provider: {
      async stream(_model, messages) {
        seen.push(messages.slice());
        const summarizing = messages.some((m) => m.content === "Summarize the preceding conversation.");
        return { content: summarizing ? "compact summary" : "done", toolCalls: [] };
      },
    },
    model: "fake",
    cwd: dir,
    task: "follow up",
    systemPrompt: "system",
    permission: async () => true,
    session,
    contextWindowTokens: 50_000,
    onCompaction: (active) => compactionEvents.push(active),
  });
  expect(result.text).toContain("done");
  expect(compactionEvents).toContain(true);
  expect(seen.length).toBeGreaterThanOrEqual(2);
  const mainCall = seen[seen.length - 1];
  // Most old history is summarized away; only the recent-tail budget stays verbatim.
  expect(mainCall.filter((message) => message.content === "x".repeat(30_000)).length).toBeLessThan(6);
  expect(mainCall.some((message) => typeof message.content === "string" && message.content.includes("compact summary"))).toBe(true);
});

describe("volatile section", () => {
  it("keeps the task and corrections near tool results without storing the reminder", async () => {
    const seen: ProviderMessage[][] = [];
    const session = new SessionStore("reminder-test");
    const task = "Check the project without editing.";
    const correction = "Only report files at the root.";
    const result = await runAgent({
      provider: {
        async stream(_model, messages) {
          seen.push(messages.slice());
          return seen.length <= 2
            ? {
                content: "",
                toolCalls: [{ id: String(seen.length), type: "function", function: { name: "list_files", arguments: "{}" } }],
              }
            : { content: "done", toolCalls: [] };
        },
      },
      model: "fake",
      cwd: dir,
      task,
      systemPrompt: "system",
      getSteeringMessages: () => seen.length === 1 ? [{ role: "user", content: correction }] : [],
      permission: async () => true,
      session,
    });
    expect(seen[2].at(-2)).toMatchObject({ role: "tool", tool_call_id: "2", cacheBreakpoint: true });
    expect(seen[2].at(-1)?.content).toContain(JSON.stringify([task, correction]));
    expect(result.userInputs).toEqual([task, correction]);
    expect(session.loadContextMessages().some((message) => message.content?.includes("Current user instructions from"))).toBe(false);
  });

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
