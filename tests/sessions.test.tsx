import { createElement } from "react";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderToString } from "ink";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  findLatestSessionForProject,
  listSessions,
  SessionStore,
  type SessionInfo,
} from "../src/session.js";
import { filterSessions, formatSessionTime, SessionPicker } from "../src/tui/SessionPicker.js";
import { entriesFromMessages } from "../src/tui/state.js";
import { TranscriptViewport } from "../src/tui/Transcript.js";

let home: string;
let sessions: string;
let env: NodeJS.ProcessEnv;

function msg(content: string) {
  return { type: "message", message: { role: "user", content } };
}

function writeSession(id: string, events: unknown[], mtime: Date) {
  const file = path.join(sessions, `${id}.jsonl`);
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  fs.utimesSync(file, mtime, mtime);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-sessions-"));
  sessions = path.join(home, "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  env = { AI_HARNESS_HOME: home };
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("session listing", () => {
  it("lists most-recent-first with project, count and preview", () => {
    writeSession("sess-a", [{ type: "meta", cwd: "/work/alpha" }, msg("alpha task")], new Date("2026-01-01T10:00:00"));
    writeSession("sess-b", [{ type: "meta", cwd: "/work/beta" }, msg("beta task")], new Date("2026-01-02T10:00:00"));
    writeSession("sess-c", [{ type: "meta", cwd: "/work/alpha" }, msg("alpha followup")], new Date("2026-01-03T10:00:00"));

    const all = listSessions(env);
    expect(all.map((s) => s.id)).toEqual(["sess-c", "sess-b", "sess-a"]);
    expect(all[0]).toMatchObject({ cwd: "/work/alpha", projectLabel: "alpha", messageCount: 1, preview: "alpha followup" });
  });

  it("finds the latest session for a project only", () => {
    writeSession("sess-a", [{ type: "meta", cwd: "/work/alpha" }, msg("one")], new Date("2026-01-01T10:00:00"));
    writeSession("sess-b", [{ type: "meta", cwd: "/work/beta" }, msg("two")], new Date("2026-01-02T10:00:00"));
    writeSession("sess-c", [{ type: "meta", cwd: "/work/alpha" }, msg("three")], new Date("2026-01-03T10:00:00"));

    expect(findLatestSessionForProject("/work/alpha", env)?.id).toBe("sess-c");
    expect(findLatestSessionForProject("/work/beta", env)?.id).toBe("sess-b");
    expect(findLatestSessionForProject("/work/gamma", env)).toBeUndefined();
  });

  it("learns the project from a resume event on legacy files", () => {
    writeSession(
      "sess-legacy",
      [msg("old") , { type: "resume", cwd: "/work/gamma" }],
      new Date("2026-01-04T10:00:00"),
    );
    expect(findLatestSessionForProject("/work/gamma", env)?.id).toBe("sess-legacy");
  });

  it("writes a meta line on first append and round-trips messages", () => {
    const prev = process.env.BIGO_HOME;
    process.env.BIGO_HOME = home;
    try {
      const store = new SessionStore("sess-meta");
      store.appendMessage({ role: "user", content: "hello" });
      const lines = fs.readFileSync(store.file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(lines[0]).toMatchObject({ type: "meta", cwd: process.cwd() });
      expect(store.loadMessages()).toEqual([{ role: "user", content: "hello" }]);
      expect(store.exists()).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.BIGO_HOME;
      else process.env.BIGO_HOME = prev;
    }
  });
});

describe("entriesFromMessages", () => {
  it("replays user, tool (done, full result) and assistant entries", () => {
    const entries = entriesFromMessages([
      { role: "user", content: "read it" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
        ],
      },
      { role: "tool", content: "filebody", tool_call_id: "c1", name: "read_file" },
      { role: "assistant", content: "done" },
    ], 10);
    expect(entries.map((e) => e.kind)).toEqual(["user", "tool", "assistant"]);
    expect(entries[1]).toMatchObject({ id: 11, status: "done", argsSummary: "a.ts", result: "filebody" });
  });

  it("marks error tool results", () => {
    const entries = entriesFromMessages([
      { role: "tool", content: "Error in bash: boom", tool_call_id: "x", name: "bash" },
    ]);
    expect(entries[0]).toMatchObject({ kind: "tool", status: "error" });
  });

  it("replays background Bash notifications as tool cards with decoded output", () => {
    const entries = entriesFromMessages([
      { role: "user", content: "Run the checks" },
      { role: "user", content: [
        "<bash_notification>",
        "<task_id>bash-13</task_id>",
        "<command>cd web &amp;&amp; npm test 2&gt;&amp;1</command>",
        "<status>exit 0 · 69s</status>",
        "<output>2 &lt; 3 &amp;&amp; 4 &gt; 3\nAll checks passed</output>",
        "</bash_notification>",
      ].join("\n") },
      { role: "user", content: [
        "<bash_notification>",
        "<task_id>bash-14</task_id>",
        "<command>npm run build</command>",
        "<status>exit 1 · 45s</status>",
        "</bash_notification>",
      ].join("\n") },
    ]);
    expect(entries.slice(1)).toMatchObject([
      { kind: "tool", name: "bash", status: "done", argsSummary: "bash-13 · exit 0 · 69s — cd web && npm test 2>&1",
        result: "2 < 3 && 4 > 3\nAll checks passed" },
      { kind: "tool", name: "bash", status: "error", argsSummary: "bash-14 · exit 1 · 45s — npm run build" },
    ]);

    const frame = (showFullResults: boolean) => renderToString(createElement(TranscriptViewport, {
      entries, active: [], spinner: "", width: 90, offset: 0, showFullResults,
    }), { columns: 90 });
    expect(frame(false)).not.toContain("<bash_notification>");
    expect(frame(false)).not.toContain("All checks passed");
    expect(frame(true)).toContain("2 < 3 && 4 > 3");
    expect(frame(true)).toContain("All checks passed");
  });

  it("keeps ordinary user text that mentions a Bash notification", () => {
    const text = "<bash_notification> example from the docs";
    expect(entriesFromMessages([{ role: "user", content: text }])).toEqual([
      { id: 1, kind: "user", text },
    ]);
  });
});

describe("session picker", () => {
  const fixture: SessionInfo[] = [
    {
      id: "sess-new",
      file: "/x/sess-new.jsonl",
      modifiedAt: new Date("2026-01-03T10:00:00").getTime(),
      cwd: "/work/alpha",
      projectLabel: "alpha",
      messageCount: 4,
      preview: "alpha followup task",
    },
    {
      id: "sess-old",
      file: "/x/sess-old.jsonl",
      modifiedAt: new Date("2026-01-01T10:00:00").getTime(),
      cwd: "/work/beta",
      projectLabel: "beta",
      messageCount: 2,
      preview: "beta task",
    },
  ];

  it("filters by project/preview", () => {
    expect(filterSessions(fixture, "alpha").map((s) => s.id)).toEqual(["sess-new"]);
    expect(filterSessions(fixture, "beta task").map((s) => s.id)).toEqual(["sess-old"]);
    expect(filterSessions(fixture, "")).toHaveLength(2);
  });

  it("formats session times", () => {
    const now = new Date("2026-01-03T15:00:00").getTime();
    expect(formatSessionTime(new Date("2026-01-03T10:00:00").getTime(), now)).toMatch(/10:00/);
    expect(formatSessionTime(new Date("2026-01-02T10:00:00").getTime(), now)).toContain("Yesterday");
    expect(formatSessionTime(new Date("2025-12-01T10:00:00").getTime(), now)).toBe("2025-12-01");
  });

  it("renders the picker with current marked", () => {
    const out = renderToString(
      createElement(SessionPicker, {
        sessions: fixture,
        currentSessionId: "sess-new",
        onSelect: () => {},
        onClose: () => {},
        width: 100,
      }),
      { columns: 100 },
    ).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    expect(out).toContain("Resume session");
    expect(out).toContain("alpha followup task");
    expect(out).toContain("✓");
  });
});
