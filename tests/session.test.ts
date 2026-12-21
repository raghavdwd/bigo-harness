import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listSessions, listSessionsForProject, SessionStore } from "../src/session.js";
import { runAgent } from "../src/agent/loop.js";
import type { Provider, ProviderMessage } from "../src/agent/types.js";
import { MODEL_TOOL_RESULT_CHARS } from "../src/config/constants.js";
import { countOccurrences, truncate } from "../src/util.js";
import { entriesFromMessages } from "../src/tui/state.js";
import { deriveTodos } from "../src/todo.js";

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-home-"));
  process.env.AI_HARNESS_HOME = home;
});
afterEach(() => {
  delete process.env.AI_HARNESS_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("session store", () => {
  it("keeps private text drafts per session and exposes a preview for draft-only sessions", () => {
    const first = new SessionStore("first-draft");
    const second = new SessionStore("second-draft");
    first.saveDraft("first line\nsecond line", home);
    second.saveDraft("other draft", home);
    expect(new SessionStore(first.id).loadDraft()).toBe("first line\nsecond line");
    expect(second.loadDraft()).toBe("other draft");
    expect(first.loadMessages()).toEqual([]);
    expect(listSessionsForProject(home)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.id, draftPreview: "first line second line" }),
      expect.objectContaining({ id: second.id, draftPreview: "other draft" }),
    ]));
    first.saveDraft("", home);
    expect(first.loadDraft()).toBe("");
    expect(listSessionsForProject(home).find(({ id }) => id === first.id)?.draftPreview).toBeUndefined();
  });

  it("persists messages and honours clear", () => {
    const s = new SessionStore("test-session");
    s.appendMessage({ role: "user", content: "hi" });
    s.appendMessage({ role: "system", content: "ignored" });
    expect(s.loadMessages()).toEqual([{ role: "user", content: "hi" }]);

    s.append({ type: "clear" });
    expect(s.loadMessages()).toEqual([]);

    s.appendMessage({ role: "user", content: "again" });
    expect(new SessionStore("test-session").loadMessages()).toEqual([
      { role: "user", content: "again" },
    ]);
    expect(SessionStore.latestId()).toBe("test-session");
  });

  it("replays a completed turn with its elapsed time and drops that time on rewind", () => {
    const session = new SessionStore("completed-turn");
    session.appendMessage({ role: "user", content: "inspect the file" });
    session.appendMessage({
      role: "assistant",
      content: "I will read it.",
      tool_calls: [{ id: "read", type: "function", function: { name: "read_file", arguments: '{"path":"file.ts"}' } }],
    });
    session.appendMessage({ role: "tool", content: "original contents", tool_call_id: "read", name: "read_file" });
    session.appendMessage({ role: "user", content: "also check its name" });
    session.appendMessage({ role: "assistant", content: "Inspection complete." });
    session.appendCompletedTurn({ fromMessage: 0, elapsedMs: 123_000 });

    const { messages, completedTurns } = session.loadTranscript();
    const entries = entriesFromMessages(messages, 1, completedTurns);
    const work = entries[1];
    expect(work).toMatchObject({ kind: "work", elapsedMs: 123_000 });
    expect(entries.find((entry) => entry.kind === "tool")).toMatchObject({
      argsSummary: "file.ts", result: "original contents", workId: work.id,
    });
    expect(entries.at(-1)).toMatchObject({ kind: "assistant", text: "Inspection complete." });
    expect(entries.at(-1)?.workId).toBeUndefined();
    expect(session.loadContextMessages()).toEqual(messages);

    session.truncateContext(3);
    expect(session.loadTranscript().completedTurns.size).toBe(0);
  });

  it("reuses the checkpoint on the next request and keeps the original tool output searchable", async () => {
    const session = new SessionStore("checkpoint");
    const content = `first line\n${"x".repeat(11_000)}\nlast line`;
    for (let index = 0; index < 17; index++) {
      session.appendMessage({
        role: "assistant", content: null,
        tool_calls: [{ id: `call-${index}`, type: "function", function: { name: "read_file", arguments: '{}' } }],
      });
      session.appendMessage({ role: "tool", content, tool_call_id: `call-${index}` });
    }
    const requests: ProviderMessage[][] = [];
    const provider: Provider = { stream: async (_model, messages) => {
      requests.push(messages.map((message) => ({ ...message })));
      return { content: "Done", toolCalls: [], usage: { promptTokens: 400, completionTokens: 10, costUsd: 0.002 } };
    } };
    const options = { provider, model: "fake", cwd: home, systemPrompt: "stable", permission: async () => false };

    await runAgent({ ...options, task: "first task", session });
    const resumed = new SessionStore("checkpoint");
    await runAgent({ ...options, task: "follow-up", session: resumed });

    // The seeded history is large enough that turn 1 auto-compacts first
    // (summarizer request), so the actual task request is the second one.
    const taskRequest = requests.find((r) => r.some((m) => m.content === "first task")) ?? requests[0];
    const taskIndex = requests.indexOf(taskRequest);
    expect(taskRequest.filter((message) => message.content === "first task")).toHaveLength(1);
    const followUp = requests[taskIndex + 1];
    if (followUp) {
      // The rolling cacheBreakpoint marker moves per request by design; strip
      // it before comparing the stable prefix bytes.
      const strip = (msgs: typeof taskRequest) => msgs.map(({ cacheBreakpoint: _b, ...m }) => m);
      expect(strip(followUp.slice(0, taskRequest.length))).toEqual(strip(taskRequest));
    }
    // Turn-boundary auto-compaction replaced the old prefix with one summary
    // message (the mechanical checkpoint path is now a last-resort fallback).
    expect(taskRequest.some((message) => typeof message.content === "string" && message.content.includes("conversation summary"))).toBe(true);
    const recentTool = taskRequest.filter((message) => message.role === "tool").at(-1);
    expect(recentTool?.content).toHaveLength(MODEL_TOOL_RESULT_CHARS);
    expect(recentTool?.content).toContain("last line");
    expect(resumed.loadMessages()[1].content).toBe(content);
    const fileText = fs.readFileSync(session.file, "utf8");
    expect(fileText.match(/context_checkpoint|"type":"compaction"/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(resumed.loadUsage().promptTokens).toBeGreaterThanOrEqual(800);
    resumed.append({ type: "clear" });
    expect(resumed.loadContextMessages()).toEqual([]);
    expect(resumed.loadUsage().costUsd).toBe(0.006);
  });

  it("drops orphaned tool results from compacted context replay", () => {
    const session = new SessionStore("orphan-compaction");
    session.appendMessage({ role: "user", content: "inspect files" });
    session.appendCompaction(1, { role: "user", content: "summary" }, [
      { role: "tool", content: "orphan result", tool_call_id: "call_orphan", name: "read_file" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_kept", type: "function", function: { name: "read_file", arguments: "{}" } }],
      },
      { role: "tool", content: "kept result", tool_call_id: "call_kept", name: "read_file" },
    ]);

    const context = session.loadContextMessages();
    expect(context.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(context.some((m) => m.tool_call_id === "call_orphan")).toBe(false);
    expect(context.at(-1)?.tool_call_id).toBe("call_kept");
  });

  it("keeps todos derivable from the full transcript after compaction (restart)", () => {
    const session = new SessionStore("todo-restart");
    session.appendMessage({ role: "user", content: "do the work" });
    session.appendMessage({
      role: "assistant",
      content: null,
      tool_calls: [{
        id: "c1", type: "function",
        function: { name: "todo", arguments: JSON.stringify({ action: "add", text: "Persist me" }) },
      }],
    });
    session.appendMessage({ role: "tool", content: "ok", tool_call_id: "c1", name: "todo" });
    session.appendCompaction(2, { role: "user", content: "summary" }, [{ role: "user", content: "continue" }]);

    const reopened = new SessionStore("todo-restart");
    expect(deriveTodos(reopened.loadContextMessages()).items).toEqual([]);
    expect(deriveTodos(reopened.loadMessages()).items).toEqual([
      { id: 1, text: "Persist me", status: "pending" },
    ]);
  });

  it("lists only sessions recorded for the given directory", () => {
    const writeSession = (id: string, cwd?: string) => {
      const store = new SessionStore(id);
      fs.mkdirSync(path.dirname(store.file), { recursive: true });
      const lines = [
        ...(cwd ? [JSON.stringify({ type: "meta", cwd })] : []),
        JSON.stringify({ type: "message", message: { role: "user", content: `hi from ${id}` } }),
      ];
      fs.writeFileSync(store.file, `${lines.join("\n")}\n`);
    };
    writeSession("proj-a-1", "/work/alpha");
    writeSession("proj-a-2", "/work/alpha");
    writeSession("proj-b-1", "/work/beta");
    writeSession("legacy-no-meta");

    expect(listSessionsForProject("/work/alpha").map((s) => s.id).sort()).toEqual(["proj-a-1", "proj-a-2"]);
    expect(listSessionsForProject("/work/beta").map((s) => s.id)).toEqual(["proj-b-1"]);
    expect(listSessionsForProject("/work/gamma")).toEqual([]);
  });

  it("global resume picks the most recently active session, not the lexicographically last filename (#32)", () => {
    const write = (id: string, mtime: Date) => {
      const store = new SessionStore(id);
      fs.mkdirSync(path.dirname(store.file), { recursive: true });
      fs.writeFileSync(store.file, `${JSON.stringify({ type: "message", message: { role: "user", content: `hi from ${id}` } })}\n`);
      fs.utimesSync(store.file, mtime, mtime);
    };
    // Filename order: a-session < z-session. Activity order is the reverse:
    // a-session was reopened most recently, so global --resume must pick it.
    write("z-session", new Date("2026-01-01T00:00:00Z"));
    write("a-session", new Date("2026-06-01T00:00:00Z"));

    expect(listSessions().map((s) => s.id)).toEqual(["a-session", "z-session"]);
    expect(SessionStore.latestId()).toBe("a-session");
  });

  it("global resume is undefined with empty history, and explicit ids still load (#32)", () => {
    expect(SessionStore.latestId()).toBeUndefined();
    expect(listSessions()).toEqual([]);

    const explicit = new SessionStore("chosen-session");
    explicit.appendMessage({ role: "user", content: "explicit" });
    expect(new SessionStore("chosen-session").loadMessages()).toEqual([{ role: "user", content: "explicit" }]);
    // A single session is trivially the most recently active one.
    expect(SessionStore.latestId()).toBe("chosen-session");
  });
});

describe("utilities", () => {
  it("truncates long output and counts occurrences", () => {
    expect(truncate("abcdef", 3)).toContain("truncated 3 chars");
    expect(countOccurrences("ababab", "ab")).toBe(3);
    expect(countOccurrences("aaa", "")).toBe(0);
  });
});
