import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { createElement, createRef } from "react";
import { Box, render, renderToString, Text, type DOMElement } from "ink";
import stringWidth from "string-width";
import { describe, expect, it, vi } from "vitest";
import { runAgent } from "../src/agent/loop.js";
import type { Provider, ProviderResponse } from "../src/agent/types.js";
import { TRANSCRIPT_PAGE_SIZE } from "../src/config/constants.js";
import { bash } from "../src/tools/bash.js";
import { BackgroundTaskManager, type BackgroundTaskInfo } from "../src/tools/background.js";
import { Markdown } from "../src/tui/markdown.js";
import { BIGO_LOGO_LINES } from "../src/tui/logo.js";
import { App } from "../src/tui/App.js";
import { SessionStore } from "../src/session.js";
import { CheckpointStore } from "../src/checkpoint.js";
import { copyChoices, conversationTurns } from "../src/tui/conversationActions.js";
import { workspaceChanges } from "../src/tui/workspaceChanges.js";
import { EntryView, estimateEntryLines, Transcript, TranscriptViewport } from "../src/tui/Transcript.js";
import { findTranscriptMatches, locateTranscriptMatch } from "../src/tui/TranscriptSearch.js";
import { CursorGlyph, InputBox } from "../src/tui/InputBox.js";
import * as clipboard from "../src/tui/clipboard.js";
import { formatFileMention, parseFileMentions } from "../src/tui/fileMentions.js";
import { createMouseReader } from "../src/tui/mouse.js";
import { StatusBar } from "../src/tui/StatusBar.js";
import { TodoPanel, todoProgress } from "../src/tui/TodoPanel.js";
import { SubagentBar } from "../src/tui/SubagentBar.js";
import type { SubagentTaskSnapshot } from "../src/subagents/manager.js";
import { getTheme } from "../src/tui/themes.js";
import {
  addToHistory,
  cachedPercent,
  createInitialState,
  filterSlashCommands,
  formatCost,
  formatMaxSteps,
  parseMaxStepsArg,
  requestKey,
  formatTokens,
  historyNext,
  historyPrevious,
  seedHistoryFromMessages,
  tuiReducer,
  type Entry,
  type TuiState,
} from "../src/tui/state.js";

function applyAll(state: TuiState, actions: Parameters<typeof tuiReducer>[1][]) {
  return actions.reduce(tuiReducer, state);
}

describe("tui reducer", () => {
  it("keeps per-model readings and counts streamed usage once when a turn ends", () => {
    const usage = { promptTokens: 120, completionTokens: 12, cachedTokens: 40 };
    const s = applyAll(createInitialState(), [
      { type: "submit", text: "work" },
      { type: "step_usage", usage },
      { type: "request_metrics", providerId: "a", selectedModel: "main", metrics: { model: "main", promptTokens: 120, cachedTokens: 40 } },
      { type: "request_metrics", providerId: "a", selectedModel: "main", metrics: { model: "fallback", promptTokens: 150, cachedTokens: 0 } },
      { type: "turn_done", usage },
    ]);
    expect(s.usage).toEqual(usage);
    expect(s.liveUsage).toBeUndefined();
    expect(s.requests[requestKey("a", "main")]).toMatchObject({ model: "main", promptTokens: 120, cachedTokens: 40 });
    expect(s.requests[requestKey("a", "fallback")]).toMatchObject({ model: "fallback", promptTokens: 150, cachedTokens: 0 });
    expect(s.requests[requestKey("b", "main")]).toBeUndefined();
    expect(s.recentRequest?.metrics.model).toBe("fallback");
  });

  it("runs a full turn: submit → stream → tool → done moves entries to static", () => {
    const s = applyAll(createInitialState(), [
      { type: "submit", text: "fix it" },
      { type: "stream_delta", text: "Hel" },
      { type: "stream_delta", text: "lo" },
      { type: "tool_start", name: "read_file", argsSummary: '{"path":"a"}' },
      { type: "tool_result", name: "read_file", result: "line1\nline2", isError: false },
      { type: "stream_delta", text: " done" },
    ]);
    expect(s.running).toBe(true);
    expect(s.active).toHaveLength(4);
    expect(s.active[1]).toMatchObject({ kind: "assistant", text: "Hello" });
    expect(s.active[2]).toMatchObject({ kind: "tool", status: "done" });

    const done = tuiReducer(s, {
      type: "turn_done",
      usage: { promptTokens: 10, completionTokens: 5, costUsd: 0.001 },
    });
    expect(done.running).toBe(false);
    expect(done.active).toHaveLength(0);
    expect(done.entries).toHaveLength(4);
    expect(done.usage).toEqual({ promptTokens: 10, completionTokens: 5, costUsd: 0.001 });
  });

  it("attaches permission preview to the running tool and clears on resolve", () => {
    const s = applyAll(createInitialState(), [
      { type: "submit", text: "edit" },
      { type: "tool_start", name: "edit_file", argsSummary: "{}" },
      { type: "permission_pending", toolName: "edit_file", argsSummary: "{}", preview: "-old\n+new" },
    ]);
    expect(s.pendingPermission).toMatchObject({ toolName: "edit_file" });
    expect(s.active[1]).toMatchObject({ kind: "tool", preview: "-old\n+new" });
    expect(tuiReducer(s, { type: "permission_resolved" }).pendingPermission).toBeNull();
  });

  it("interrupted turn appends a system note", () => {
    const s = applyAll(createInitialState(), [
      { type: "submit", text: "x" },
      { type: "turn_done", usage: { promptTokens: 0, completionTokens: 0 }, interrupted: true },
    ]);
    expect(s.entries[s.entries.length - 1]).toMatchObject({ kind: "system", text: "Interrupted." });
  });

  it("groups completed activity under a timed summary and preserves the final reply", () => {
    const state = applyAll(createInitialState(), [
      { type: "submit", text: "inspect both files" },
      { type: "stream_delta", text: "Reading both files." },
      { type: "tool_start", name: "read_file", argsSummary: "first", callId: "call-1" },
      { type: "tool_start", name: "read_file", argsSummary: "second", callId: "call-2" },
      { type: "tool_result", name: "read_file", result: "first result", isError: false, callId: "call-1" },
      { type: "tool_result", name: "read_file", result: "second result", isError: false, callId: "call-2" },
      { type: "stream_delta", text: "Both files look good." },
      { type: "turn_done", usage: { promptTokens: 0, completionTokens: 0 }, completed: {
        finalText: "Both files look good.", elapsedMs: 62_000,
      } },
    ]);
    const work = state.entries[1];
    expect(state.entries).toMatchObject([
      { kind: "user", text: "inspect both files" },
      { kind: "work", elapsedMs: 62_000 },
      { kind: "assistant", text: "Reading both files.", workId: work.id },
      { kind: "tool", argsSummary: "first", result: "first result", workId: work.id },
      { kind: "tool", argsSummary: "second", result: "second result", workId: work.id },
      { kind: "assistant", text: "Both files look good." },
    ]);
    expect(state.entries.at(-1)?.workId).toBeUndefined();
  });
});

describe("follow-up suggestions", () => {
  it("reducer: set when idle, dismiss blocks re-set, submit/turn_done reset", () => {
    let s = tuiReducer(createInitialState(), { type: "suggestion_set", text: "run the tests" });
    expect(s.suggestion).toBe("run the tests");

    s = tuiReducer(s, { type: "suggestion_dismiss" });
    expect(s.suggestion).toBeNull();
    s = tuiReducer(s, { type: "suggestion_set", text: "run the tests" });
    expect(s.suggestion).toBeNull(); // dismissed this turn

    s = tuiReducer(s, { type: "submit", text: "hello" });
    expect(s.suggestionDismissed).toBe(false);
    s = tuiReducer(s, { type: "suggestion_set", text: "too early" });
    expect(s.suggestion).toBeNull(); // ignored while running

    s = tuiReducer(s, {
      type: "turn_done",
      usage: { promptTokens: 1, completionTokens: 1 },
    });
    s = tuiReducer(s, { type: "suggestion_set", text: "next step" });
    expect(s.suggestion).toBe("next step");
  });

  it("input box renders the ghost suggestion with its tab hint", async () => {
    const withSuggestion = await renderFrame(
      createElement(InputBox, {
        disabled: false,
        placeholder: "Type a message",
        onSubmit: () => {},
        onExit: () => {},
        suggestionText: "run the tests",
      }),
    );
    expect(withSuggestion).toContain("run the tests");
    expect(withSuggestion).toContain("(tab to accept)");

    const without = await renderFrame(
      createElement(InputBox, {
        disabled: false,
        placeholder: "Type a message",
        onSubmit: () => {},
        onExit: () => {},
        suggestionText: null,
      }),
    );
    expect(without).toContain("Type a message");
    expect(without).not.toContain("(tab to accept)");
  });
});

describe("slash menu + history helpers", () => {
  it("filters slash commands only for a bare command prefix", () => {
    expect(filterSlashCommands("/m").map((c) => c.name)).toEqual(["/model", "/mouse", "/mcp", "/memory", "/max"]);
    expect(filterSlashCommands("/model x")).toEqual([]);
    expect(filterSlashCommands("hello")).toEqual([]);
    expect(filterSlashCommands("/n").map((c) => c.name)).toEqual(["/new"]);
    expect(filterSlashCommands("/u").map((c) => c.name)).toEqual(["/usage", "/undo"]);
    expect(filterSlashCommands("/").map((command) => command.name))
      .toEqual(expect.arrayContaining(["/changes", "/copy", "/queue", "/turns"]));
    expect(filterSlashCommands("/con").map((command) => command.name)).toContain("/context");
  });

  it("parses /max arguments", () => {
    expect(parseMaxStepsArg("10")).toBe(10);
    expect(parseMaxStepsArg("inf")).toBe(Infinity);
    expect(parseMaxStepsArg("0")).toBe(Infinity);
    expect(parseMaxStepsArg("unlimited")).toBe(Infinity);
    expect(parseMaxStepsArg("abc")).toBeNull();
    expect(parseMaxStepsArg("-3")).toBeNull();
    expect(formatMaxSteps(Infinity)).toBe("unlimited steps");
    expect(formatMaxSteps(10)).toBe("10 steps per task");
  });

  it("hides skill commands on bare '/', shows them once a prefix is typed", () => {
    const extra = [{ name: "/code-review", description: "Review code" }];
    expect(filterSlashCommands("/", extra).map((c) => c.name)).not.toContain("/code-review");
    expect(filterSlashCommands("/cod", extra).map((c) => c.name)).toEqual(["/code-review"]);
  });

  it("navigates history and restores the draft", () => {
    const history = addToHistory(addToHistory([], "first"), "second");
    const cursor = { index: null, draft: "draft" };
    const up1 = historyPrevious(history, cursor);
    expect(up1.value).toBe("second");
    const up2 = historyPrevious(history, up1.cursor);
    expect(up2.value).toBe("first");
    const down1 = historyNext(history, up2.cursor);
    expect(down1.value).toBe("second");
    const down2 = historyNext(history, down1.cursor);
    expect(down2.cursor.index).toBeNull();
    expect(down2.value).toBe("draft");
    expect(addToHistory(history, "second")).toBe(history);
  });

  it("keeps multiline indentation and treats multiline slash drafts as text", () => {
    const text = "  first\n\n  second\n";
    expect(historyPrevious(addToHistory([], text), { index: null, draft: "" }).value).toBe(text);
    expect(filterSlashCommands("/\nnext line")).toEqual([]);
  });

  it("formats tokens and cost", () => {
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(4900)).toBe("4.9k");
    expect(formatTokens(999_499)).toBe("999k");
    expect(formatTokens(1_000_000)).toBe("1.0M");
    expect(formatTokens(1_234_000)).toBe("1.2M");
    expect(formatTokens(13_779_000)).toBe("14M");
    expect(formatTokens(11_934_000)).toBe("12M");
    expect(formatCost(undefined)).toBe("$-");
    expect(formatCost(0.0012)).toBe("$0.001200");
  });

  it("seeds history from a session's own user turns only", () => {
    expect(
      seedHistoryFromMessages([
        { role: "user", content: "first ask" },
        { role: "assistant", content: "answer" },
        { role: "user", content: "<task_notification>bg done</task_notification>" },
        { role: "user", content: "<bash_notification>bash-1 done</bash_notification>" },
        { role: "user", content: "second ask" },
        { role: "user", content: "second ask" },
        { role: "system", content: "ignored" },
      ]),
    ).toEqual(["first ask", "second ask"]);
  });

  it("computes cache percent only when reported, clamped to 100", () => {
    expect(cachedPercent(1000, undefined)).toBeUndefined();
    expect(cachedPercent(0, 0)).toBeUndefined();
    expect(cachedPercent(1000, 380)).toBe(38);
    expect(cachedPercent(1000, 1500)).toBe(100);
    expect(cachedPercent(3, 1)).toBe(33);
  });

  it("turn_done accumulates cached tokens and preserves unreported turns", () => {
    const s1 = applyAll(createInitialState(), [
      {
        type: "turn_done",
        usage: { promptTokens: 1000, completionTokens: 100, cachedTokens: 380, cacheCreationTokens: 50 },
      },
    ]);
    expect(s1.usage.cachedTokens).toBe(380);
    expect(s1.usage.cacheCreationTokens).toBe(50);
    const s2 = tuiReducer(s1, {
      type: "turn_done",
      usage: { promptTokens: 500, completionTokens: 50 },
    });
    expect(s2.usage.cachedTokens).toBe(380);
    expect(s2.usage.promptTokens).toBe(1500);
  });

  it("turn_start marks running without adding a user entry (notification wake-up)", () => {
    const s = tuiReducer(createInitialState(), { type: "turn_start" });
    expect(s.running).toBe(true);
    expect(s.startedAt).not.toBeNull();
    expect(s.active).toHaveLength(0);
    expect(s.entries).toHaveLength(0);
  });
});

describe("abort plumbing", () => {
  it("loop returns interrupted when signal is already aborted", async () => {
    const provider: Provider = {
      async stream() {
        throw new Error("should not be called");
      },
    };
    const controller = new AbortController();
    controller.abort();
    const result = await runAgent({
      provider,
      model: "fake",
      cwd: ".",
      task: "x",
      systemPrompt: "s",
      permission: async () => true,
      signal: controller.signal,
    });
    expect(result.interrupted).toBe(true);
    expect(result.steps).toBe(0);
  });

  it("bash tool kills the child on abort", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const promise = bash.execute({ command: "sleep 10" }, { cwd: ".", signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    const out = await promise;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(out).toContain("SIGTERM");
  });
});

// -- component smoke renders -------------------------------------------------

async function renderFrame(element: ReturnType<typeof createElement>, columns = 100): Promise<string> {
  return renderToString(element, { columns }).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

describe("multiline input", () => {
  it("inserts Shift+Enter and Ctrl+J, keeps pasted line breaks, and submits on Enter", async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 24 });
    let output = "";
    stdout.on("data", (chunk) => { output += chunk.toString(); });
    const onSubmit = vi.fn();
    const instance = render(createElement(InputBox, {
      disabled: false,
      placeholder: "Type a message",
      onSubmit,
      onExit: () => {},
    }), { stdin, stdout, interactive: true, patchConsole: false });

    try {
      await vi.waitFor(() => expect(output).toContain("\x1b[?2004h"));
      stdin.write("first");
      stdin.write("\x1b[13;2u");
      stdin.write("\x1b[200~  second\r\nthird\x1b[201~");
      await vi.waitFor(() => expect(output).toContain("third"));
      stdin.write("\n");
      stdin.write("last");
      await vi.waitFor(() => expect(output).toContain("last"));
      expect(onSubmit).not.toHaveBeenCalled();
      stdin.write("\r");
      await vi.waitFor(() => expect(onSubmit.mock.calls).toEqual([["first\n  second\nthird\nlast", []]]));
    } finally {
      instance.unmount();
    }
  });
});

describe("file mentions", () => {
  it("parses quoted paths and valid line ranges", () => {
    const quoted = formatFileMention("src/auth helper.ts", ":40-85");
    expect(quoted).toBe('@"src/auth helper.ts":40-85');
    expect(parseFileMentions(`Read ${quoted}\nand @src/types.ts:5`)).toMatchObject([
      { path: "src/auth helper.ts", range: ":40-85", complete: true },
      { path: "src/types.ts", range: ":5", complete: true },
    ]);
    expect(parseFileMentions("See @src/auth.ts:85-40")[0].complete).toBe(false);
    expect(parseFileMentions("Mail developer@example.com")).toEqual([]);
    expect(parseFileMentions("/model @provider")).toEqual([]);
  });

  it("completes project paths in place and submits the selected file and range", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-file-mentions-"));
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src", "auth.ts"), "");
    fs.writeFileSync(path.join(cwd, "src", "authz helper.ts"), "");
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 24 });
    let output = "";
    stdout.on("data", (chunk) => { output += chunk.toString(); });
    const onSubmit = vi.fn();
    const instance = render(createElement(InputBox, {
      cwd,
      disabled: false,
      placeholder: "Type a message",
      onSubmit,
      onExit: () => {},
    }), { stdin, stdout, interactive: true, patchConsole: false });
    try {
      await vi.waitFor(() => expect(output).toContain("\x1b[?2004h"));
      stdin.write("Review @auth:40-85");
      await vi.waitFor(() => expect(output).toContain("Tab/Enter insert"));
      stdin.write("\x1b[B");
      stdin.write("\r");
      await vi.waitFor(() => expect(output).toContain('Files · @"src/authz helper.ts":40-85'));
      expect(onSubmit).not.toHaveBeenCalled();
      stdin.write("\r");
      await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Review @"src/authz helper.ts":40-85', []));
    } finally {
      instance.unmount();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("subagent bar input jump", () => {
  it("calls onJumpToSubagents on Down at the newest history entry", async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 24 });
    let output = "";
    stdout.on("data", (chunk) => { output += chunk.toString(); });
    const onJumpToSubagents = vi.fn();
    const instance = render(createElement(InputBox, {
      disabled: false,
      placeholder: "Type a message",
      onSubmit: () => {},
      onExit: () => {},
      onJumpToSubagents,
    }), { stdin, stdout, interactive: true, patchConsole: false });
    try {
      await vi.waitFor(() => expect(output).toContain("\x1b[?2004h"));
      stdin.write("\x1b[B");
      await vi.waitFor(() => expect(onJumpToSubagents).toHaveBeenCalledTimes(1));
    } finally {
      instance.unmount();
    }
  });
});

describe("transcript search", () => {
  const entries: Entry[] = [
    { id: 1, kind: "welcome", project: "error[1]", resumed: false },
    { id: 2, kind: "assistant", text: "Discussed ERROR[1] and error1." },
    { id: 3, kind: "tool", name: "read_file", argsSummary: "file.ts", status: "done", result: "start\nError[1] hidden output\nother" },
  ];

  it("matches literal text in collapsed tool results and skips the welcome message", () => {
    expect(findTranscriptMatches(entries, "error[1]")).toMatchObject([
      { entryId: 2, label: "Assistant", start: 10, end: 18 },
      { entryId: 3, label: "read_file", line: "Error[1] hidden output" },
    ]);
    expect(findTranscriptMatches(entries, " ")).toEqual([]);
  });

  it("locates the selected result in rendered rows with ANSI formatting", async () => {
    const [match] = findTranscriptMatches(entries, "hidden output");
    const rendered = await renderFrame(createElement(EntryView, { entry: entries[2], spinner: "", showFullResults: true }));
    const row = locateTranscriptMatch(rendered.replace("hidden output", "\x1b[1mhidden\x1b[22m output"), match);
    expect(rendered.split("\n")[row]).toContain("Error[1] hidden output");
  });
});

describe("markdown rendering", () => {
  const md = (text: string, width = 80) => renderFrame(createElement(Markdown, { text, width }), width);

  it("renders headings, inline styles, lists, quotes, fences and links", async () => {
    const frame = await md(
      [
        "# Big Title",
        "Some **important** and *emphasis* and `xyzzy` and ~~gone~~ text.",
        "- [x] finished task",
        "- plain item",
        "1. first numbered",
        "> quoted words here",
        "```ts",
        "const zzz = 42;",
        "```",
        "[Example Site](https://example.com) and <https://example.org>",
      ].join("\n"),
    );
    expect(frame).toContain("Big Title");
    expect(frame).not.toContain("# Big Title");
    expect(frame).toContain("important");
    expect(frame).not.toContain("**important**");
    expect(frame).toContain("emphasis");
    expect(frame).toContain("xyzzy");
    expect(frame).toContain("gone");
    expect(frame).toContain("☑");
    expect(frame).toContain("finished task");
    expect(frame).not.toContain("[x]");
    expect(frame).toContain("first numbered");
    expect(frame).toContain("quoted words here");
    expect(frame).toContain("const zzz = 42;");
    expect(frame).toContain("Example Site");
    expect(frame).toContain("https://example.com");
    expect(frame).toContain("https://example.org");
  });

  it("renders pipe tables with aligned columns", async () => {
    const frame = await md(["| Name | Age |", "|---|---|", "| Ada | 36 |", "| Bo | 7 |"].join("\n"));
    expect(frame).toContain("Name");
    expect(frame).toContain("Ada");
    expect(frame).toContain("36");
  });

  it("wraps both cells independently and keeps the column boundary fixed", async () => {
    const link = "https://example.com/very/long/url/for/reference/evidence-and-results";
    const markdown = [
      "| Topic block | How often / evidence |",
      "| --- | --- |",
      `| **First topic** includes a very long explanation with a second line and a left-side ending | A Chinese name 表格 and [source](${link}) support the right-side ending |`,
      "| Second topic | Another example |",
    ].join("\n");
    const width = 68;
    const frame = await md(markdown, width);
    const lines = frame.split("\n");
    const separated = lines.filter((line) => line.includes("│"));
    const splitAt = stringWidth(separated[0].split("│")[0]);
    expect(separated.length).toBeGreaterThan(3);
    expect(separated.every((line) => stringWidth(line.split("│")[0]) === splitAt)).toBe(true);
    const left = separated.map((line) => line.split("│")[0]).join(" ").replace(/\s+/g, " ");
    const right = separated.map((line) => line.split("│")[1]).join("").replace(/\s+/g, "");
    expect(left).toContain("left-side ending");
    expect(left).toContain("Second topic");
    expect(left).not.toContain("evidence-and-results");
    expect(right).toContain(link);
    expect(right).toContain("right-sideending");
    expect(lines.every((line) => stringWidth(line) <= width)).toBe(true);
  });

  it("stacks labeled rows on narrow screens and keeps literal pipes inside cells", async () => {
    const markdown = [
      "| Topic details | Evidence notes |",
      "| --- | --- |",
      "| First `a | b` with added detail | Source one has some extra text to wrap |",
      "| Second with a literal \\| pipe | Source two has some extra text to wrap |",
      "## After the table",
    ].join("\n");
    const width = 27;
    const frame = await md(markdown, width);
    expect(frame.match(/Topic details/g)).toHaveLength(2);
    expect(frame.match(/Evidence notes/g)).toHaveLength(2);
    expect(frame).toContain("a | b");
    expect(frame).toMatch(/\|\s+pipe/);
    expect(frame).toContain("After the table");
    expect(frame.split("\n").every((line) => stringWidth(line) <= width)).toBe(true);
    const entry: Entry = { id: 1, kind: "assistant", text: markdown };
    const rendered = await renderFrame(createElement(EntryView, { entry, spinner: "", width: width + 4 }), width + 4);
    expect(estimateEntryLines(entry, width + 4, false)).toBe(rendered.trimEnd().split("\n").length);
  });

  it("tolerates streaming fragments: unclosed fence and escapes", async () => {
    expect(await md("```ts\nconst partial = 1;")).toContain("const partial = 1;");
    expect(await md("\\*literal\\* text")).toContain("*literal* text");
    expect(await md("unclosed **bold")).toContain("**bold");
  });
});

describe("startup screen", () => {
  it("keeps the REPL logo art at five uniform rows", () => {
    expect(BIGO_LOGO_LINES).toHaveLength(5);
    expect(new Set(BIGO_LOGO_LINES.map((l) => l.length)).size).toBe(1);
    expect(BIGO_LOGO_LINES.join("")).toContain("█");
  });

  it("shows the wordmark and leaves the command list behind /help", async () => {
    const frame = await renderFrame(createElement(App, {
      getProvider: () => { throw new Error("startup should not need a provider"); },
      providerStatuses: [],
      initialProviderId: "custom",
      initialTheme: getTheme("midnight", "/tmp/startup-project")!,
      cwd: "/tmp/startup-project",
      buildPrompt: () => "",
      session: new SessionStore("startup-session-id"),
      initialModel: "design-model",
      initialPermissionMode: "plan",
      alternateScreen: true,
      maxSteps: 1,
      resumed: false,
    }));
    expect(frame.split("\n").filter((line) => line.includes("█"))).toHaveLength(5);
    expect(frame).toContain("startup-project");
    expect(frame).toContain("Type a message");
    expect(frame).toContain("/help shortcuts");
    expect(frame).toContain("ready · ≡ plan");
    expect(frame.match(/design-model/g)).toHaveLength(1);
    for (const hidden of ["startup-session-id", "/permissions", "0 tok", "$-"]) {
      expect(frame).not.toContain(hidden);
    }
  });

  it("keeps the compact header on one line after resuming on a narrow terminal", async () => {
    const entry: Entry = { id: 1, kind: "welcome", project: "a-long-project-directory-with-a-suffix", resumed: true };
    const frame = await renderFrame(createElement(EntryView, { spinner: "", width: 36, entry }), 36);
    const visible = frame.split("\n").filter((line) => line.trim());
    expect(visible).toHaveLength(1);
    expect(visible[0]).toContain("◆ BIGO");
    expect(visible[0]).toContain("Resumed");
  });

  it("stacks the project below the wordmark when the header cannot fit side by side", async () => {
    const entry: Entry = { id: 1, kind: "welcome", project: "startup-project", resumed: false };
    const frame = await renderFrame(createElement(EntryView, { spinner: "", width: 56, entry }), 56);
    const visible = frame.split("\n").filter((line) => line.trim());
    expect(visible).toHaveLength(6);
    expect(visible[4]).toContain("█");
    expect(visible[5]).toContain("startup-project");
  });
});

describe("input caret", () => {
  it("renders the caret inverse-video so it is visible on spaces/end-of-input", async () => {
    const chalk = (await import("chalk")).default as unknown as { level: number };
    const prevLevel = chalk.level;
    chalk.level = 3;
    try {
      const out = renderToString(createElement(CursorGlyph, { char: " " }), { columns: 20 });
      expect(out).toContain("\x1b[7m"); // inverse video => accent-colored block caret
    } finally {
      chalk.level = prevLevel;
    }
  });
});

describe("transcript height budget", () => {
  it("stacks tool calls across transcript pages and keeps the inline live region compact", async () => {
    const width = 48;
    const entries: Entry[] = [
      { id: 0, kind: "system", text: "Preparing checks" },
      ...Array.from({ length: TRANSCRIPT_PAGE_SIZE }, (_, index): Entry => ({
        id: index + 1, kind: "tool", name: "read_file", status: "done",
        argsSummary: `file-${index + 1}${index === 0 ? ` ${"directory/".repeat(6)}hidden-suffix` : ""}`,
      })),
    ];
    const active: Entry[] = [
      { id: 100, kind: "subagent", status: "done", subagentType: "explore", taskId: "scan", description: "" },
      ...[101, 102, 103].map((id): Entry => ({
        id, kind: "tool", name: "grep", status: "done", argsSummary: `pattern-${id}`, result: "match",
      })),
    ];
    const props = { entries, active, spinner: "", width };
    const fullscreen = await renderFrame(createElement(TranscriptViewport, { ...props, offset: 0 }), width);
    const inline = await renderFrame(createElement(Transcript, { ...props, height: 13 }), width);

    for (const output of [fullscreen, inline]) {
      const rows = output.split("\n");
      const first = rows.findIndex((row) => row.includes("read_file file-1"));
      const last = rows.findIndex((row) => row.includes("grep pattern-103"));
      expect(rows[first - 1]).toBe("");
      expect(rows[first]).toContain("✓ ≡ read_file");
      expect(rows[last]).toContain("✓ ⌕ grep");
      expect(output).toContain("✓ ↳ explore subagent");
      expect(rows.slice(first, last + 1)).toHaveLength(TRANSCRIPT_PAGE_SIZE + active.length);
      expect(rows.slice(first, last + 1).every((row) => row.includes("✓"))).toBe(true);
      expect(output).not.toContain("hidden-suffix");
    }
  });

  it("keeps only the latest active entries live in a short terminal", async () => {
    const active = [0, 1, 2, 3, 4].map((i) => ({
      id: i + 1,
      kind: "user" as const,
      text: `unique-msg-${i}`,
    }));
    const frame = await renderFrame(
      createElement(Transcript, { entries: [], active, spinner: "⠋", width: 80, height: 10 }),
    );
    expect(frame).toContain("unique-msg-4");
    expect(frame).not.toContain("earlier entries");
    expect(frame).not.toContain("unique-msg-0");
    expect(frame).not.toContain("unique-msg-1");
  });

  it("scrolls through the rows of one long fullscreen entry and leaves room for the input", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => `reply-row-${String(i + 1).padStart(2, "0")}`);
    const entries = [{ id: 1, kind: "assistant" as const, text: `\`\`\`text\n${rows.join("\n")}\n\`\`\`` }];
    const frame = (offset: number) => renderFrame(
      createElement(Box, { flexDirection: "column", maxHeight: 7 },
        createElement(TranscriptViewport, { entries, active: [], spinner: "⠋", width: 80, offset }),
        createElement(Box, { flexShrink: 0 }, createElement(Text, null, "input stays visible")),
      ),
    );

    const top = await frame(0);
    const middle = await frame(10);
    expect(top).toContain("reply-row-01");
    expect(top).not.toContain("reply-row-12");
    expect(middle).toContain("reply-row-12");
    expect(middle).not.toContain("reply-row-01");
    for (const output of [top, middle]) {
      expect(output.trimEnd().split("\n")).toHaveLength(7);
      expect(output).toContain("input stays visible");
    }
  });

  it("keeps a long fullscreen transcript scrollable while mounting only nearby entries", async () => {
    const entries: Entry[] = Array.from({ length: 240 }, (_, id) => ({
      id, kind: "system", text: `message-${id}`,
    }));
    const contentRef = createRef<DOMElement>();
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 8 });
    let output = "";
    stdout.on("data", (chunk) => { output = chunk.toString(); });
    const frame = (offset: number) => createElement(Box, { flexDirection: "column", maxHeight: 8 },
      createElement(TranscriptViewport, { entries, active: [], spinner: "", width: 80, offset, viewportHeight: 7, contentRef }),
      createElement(Box, { flexShrink: 0 }, createElement(Text, null, "input stays visible")),
    );
    const instance = render(frame(0), { stdout, debug: true, patchConsole: false });
    try {
      expect(output).toContain("message-0");
      expect(contentRef.current?.yogaNode?.getComputedHeight()).toBe(480);
      expect(contentRef.current?.childNodes.length).toBeLessThan(6);

      instance.rerender(frame(384));
      await vi.waitFor(() => expect(output).toContain("message-192"));
      expect(output).not.toContain("message-191");
      expect(output).toContain("input stays visible");
      expect(contentRef.current?.yogaNode?.getComputedHeight()).toBe(480);
      expect(contentRef.current?.childNodes.length).toBeLessThan(6);
    } finally {
      instance.unmount();
    }
  });

  it("estimates markdown heights including block margins", () => {
    const lines = estimateEntryLines(
      { id: 1, kind: "assistant", text: "# H\n\npara one\n\npara two" },
      80,
      false,
    );
    expect(lines).toBe(6);
  });
});

describe("fullscreen mouse reports", () => {
  it("reads clicks and split wheel reports while ignoring releases and pasted reports", () => {
    const directions: number[] = [];
    const clicks: number[] = [];
    const read = createMouseReader((direction) => directions.push(direction), (row) => clicks.push(row));
    read("\x1b[<6");
    read("4;10;5M\x1b[<65;10;5M\x1b[<81;10;5M");
    read("\x1b[<0;10;5M\x1b[<64;10;5m\x1b[20");
    read("0~\x1b[<64;10;5M\x1b[<0;10;8M\x1b[201~\x1b[<64;10;5M");
    expect(directions).toEqual([-1, 1, 1, -1]);
    expect(clicks).toEqual([4]);
  });
});

describe("completed work details", () => {
  it.each([true, false])("toggles tool details while keeping the final reply with alternateScreen=%s", async (alternateScreen) => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 24 });
    let frame = "";
    stdout.on("data", (chunk) => {
      const output = stripVTControlCharacters(chunk.toString());
      if (output.trim()) frame = output;
    });
    const cwd = "/tmp/transcript-work-project";
    const entries: Entry[] = [
      { id: 1, kind: "user", text: "Inspect the file" },
      { id: 2, kind: "work", elapsedMs: 63_000 },
      { id: 3, kind: "tool", name: "read_file", argsSummary: "source.ts", status: "done", result: "hidden source contents", workId: 2 },
      { id: 4, kind: "assistant", text: "Inspection complete." },
    ];
    const instance = render(createElement(App, {
      getProvider: () => { throw new Error("transcript should not need a provider"); },
      providerStatuses: [],
      initialProviderId: "custom",
      initialTheme: getTheme("midnight", cwd)!,
      cwd,
      buildPrompt: () => "",
      session: new SessionStore("transcript-work-test"),
      initialEntries: entries,
      initialModel: "test-model",
      initialPermissionMode: "plan",
      alternateScreen,
      maxSteps: 1,
      resumed: true,
    }), { stdin, stdout, debug: true, interactive: true, patchConsole: false });

    try {
      await vi.waitFor(() => expect(frame).toContain("Worked for 1m3s"));
      expect(frame).toContain("Inspection complete.");
      expect(frame).not.toContain("read_file");
      stdin.write("\x0f");
      await vi.waitFor(() => expect(frame).toContain("hidden source contents"));
      expect(frame).toContain("Inspection complete.");
      stdin.write("\x0f");
      await vi.waitFor(() => expect(frame).not.toContain("read_file"));
      if (alternateScreen) {
        const row = frame.split("\n").findIndex((line) => line.includes("Worked for")) + 1;
        stdin.write(`\x1b[<0;5;${row}M`);
        await vi.waitFor(() => expect(frame).toContain("hidden source contents"));
        stdin.write("\x0f");
        await vi.waitFor(() => expect(frame).not.toContain("read_file"));
        stdin.write("\x06");
        await vi.waitFor(() => expect(frame).toContain("Type to search"));
        stdin.write("hidden source");
        await vi.waitFor(() => expect(frame).toContain("1/1"));
        stdin.write("\r");
        await vi.waitFor(() => expect(frame).toContain("hidden source contents"));
      }
    } finally {
      instance.unmount();
    }
  });
});

describe("thinking level controls", () => {
  it("Ctrl+T cycles the level and /thinking sets it, notifying the owner", async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 24 });
    let frame = "";
    stdout.on("data", (chunk) => {
      const output = stripVTControlCharacters(chunk.toString());
      if (output.trim()) frame = output;
    });
    const cwd = "/tmp/thinking-project";
    const changes: string[] = [];
    const instance = render(createElement(App, {
      getProvider: () => { throw new Error("thinking controls should not need a provider"); },
      providerStatuses: [],
      initialProviderId: "openai",
      initialTheme: getTheme("midnight", cwd)!,
      cwd,
      buildPrompt: () => "",
      session: new SessionStore("thinking-test"),
      initialModel: "test-model",
      initialPermissionMode: "plan",
      initialThinkingLevel: "off",
      onThinkingLevelChange: (level) => changes.push(level),
      alternateScreen: true,
      maxSteps: 1,
      resumed: false,
    }), { stdin, stdout, debug: true, interactive: true, patchConsole: false });

    try {
      await vi.waitFor(() => expect(frame).toContain("Type a message"));
      expect(frame).toContain("think:off");
      stdin.write("\x14"); // Ctrl+T: off → low
      await vi.waitFor(() => expect(changes).toEqual(["low"]));
      await vi.waitFor(() => expect(frame).toContain("think:low"));

      stdin.write("/thinking high");
      await vi.waitFor(() => expect(frame).toContain("/thinking high"));
      for (let i = 0; i < 5 && !changes.includes("high"); i++) {
        stdin.write("\r");
        await new Promise((r) => setTimeout(r, 150));
      }
      await vi.waitFor(() => expect(changes).toEqual(["low", "high"]));
      await vi.waitFor(() => expect(frame).toContain("think:high"));
    } finally {
      instance.unmount();
    }
  });
});

describe("run interruption", () => {
  it.each(["stream", "stream Ctrl-C", "permission", "permission Ctrl-C"])("interrupts during %s", async (scenario) => {
    const home = `/tmp/bigo-double-esc-${Date.now()}`;
    vi.stubEnv("BIGO_HOME", home);
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 24 });
    let frame = "";
    stdout.on("data", (chunk) => {
      const output = stripVTControlCharacters(chunk.toString());
      if (output.trim()) frame = output;
    });
    const streaming = scenario.startsWith("stream");
    const session = new SessionStore("double-esc-test");
    const provider: Provider = {
      stream: async (_model, _messages, _tools, _onText, signal) => {
        if (!streaming) return {
          content: "",
          toolCalls: [{ id: "call", type: "function", function: { name: "bash", arguments: '{"command":"echo test"}' } }],
        };
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        });
        return { content: "", toolCalls: [] };
      },
    };
    const cwd = "/tmp/double-esc-project";
    const instance = render(createElement(App, {
      getProvider: () => provider,
      providerStatuses: [],
      initialProviderId: "custom",
      initialTheme: getTheme("midnight", cwd)!,
      cwd,
      buildPrompt: () => "test system prompt",
      session,
      initialModel: "test-model",
      initialPermissionMode: "ask",
      alternateScreen: true,
      maxSteps: 1,
      suggestionsEnabled: false,
      learningEnabled: false,
      resumed: false,
    }), { stdin, stdout, debug: true, interactive: true, patchConsole: false, exitOnCtrlC: false });

    try {
      await vi.waitFor(() => expect(frame).toContain("Type a message"));
      stdin.write("hang forever");
      await vi.waitFor(() => expect(frame).toContain("hang forever"));
      stdin.write("\r");
      await vi.waitFor(() => expect(frame).toContain(streaming ? "Esc twice" : "Allow bash"));
      if (streaming) {
        stdin.write("Waiting follow-up");
        await vi.waitFor(() => expect(frame).toContain("Waiting follow-up"));
        stdin.write("\r");
        await vi.waitFor(() => expect(frame).toContain("Queued messages (1)"));
      }
      if (scenario.endsWith("Ctrl-C")) {
        stdin.write("\x03");
      } else {
        stdin.write("\x1b");
        await vi.waitFor(() => expect(frame).toContain("Press Esc again"));
        stdin.write("\x1b");
      }
      await vi.waitFor(() => expect(frame).toContain("Interrupted."));
      await vi.waitFor(() => expect(frame).toContain("Type a message"));
      expect(frame).not.toContain("Queued messages");
      expect(session.loadContextMessages().some((message) => message.content === "Waiting follow-up")).toBe(false);
    } finally {
      instance.unmount();
      vi.unstubAllEnvs();
    }
  });
});

describe("context compaction indicator", () => {
  it.each([true, false])("shows compaction until the summary completes (automatic=%s)", async (automatic) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-context-status-"));
    vi.stubEnv("BIGO_HOME", cwd);
    const session = new SessionStore("context-status-test");
    for (let i = 0; i < 11; i++) session.appendMessage({ role: "assistant", content: "x".repeat(30_000) });
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 24 });
    let frame = "";
    stdout.on("data", (chunk) => {
      const output = stripVTControlCharacters(chunk.toString());
      if (output.trim()) frame = output;
    });
    const summary = Promise.withResolvers<ProviderResponse>();
    const provider: Provider = {
      listModels: async () => [{ id: "primary", contextLength: 100_000 }, { id: "fallback", contextLength: 80_000 }],
      stream: vi.fn<Provider["stream"]>()
        .mockReturnValueOnce(summary.promise)
        .mockResolvedValueOnce({
          model: "fallback",
          content: "Task complete",
          toolCalls: [],
          usage: { promptTokens: 20_000, completionTokens: 20, cachedTokens: 2000, costUsd: 0.01 },
        }),
    };
    const instance = render(createElement(App, {
      getProvider: () => provider,
      providerStatuses: [],
      initialProviderId: "openai",
      initialTheme: getTheme("midnight", cwd)!,
      cwd,
      buildPrompt: () => "system",
      session,
      initialModel: "primary",
      initialPermissionMode: "plan",
      alternateScreen: true,
      maxSteps: 2,
      suggestionsEnabled: false,
      learningEnabled: false,
      resumed: false,
    }), { stdin, stdout, debug: true, interactive: true, patchConsole: false });

    try {
      await vi.waitFor(() => expect(frame).toContain("ctx ?/100k"));
      const input = automatic ? "Continue the task" : "/compact";
      stdin.write(input);
      await vi.waitFor(() => expect(frame).toContain(input));
      stdin.write("\r");
      await vi.waitFor(() => expect(frame).toContain("Compacting context window"));
      expect(frame).not.toContain("ctx 90k");
      summary.resolve({ content: "Short summary", toolCalls: [], usage: { promptTokens: 90_000, completionTokens: 10 } });
      await vi.waitFor(() => expect(frame).toContain(automatic ? "Task complete" : "Context compacted"));
      expect(frame).not.toContain("Compacting context window");
      if (automatic) {
        expect(frame).toContain("ctx 20k/80k (25%)");
        expect(frame).toContain("cache 10% (2.0k)");
        expect(frame).toContain("fallback");
        expect(frame).toContain("session 110k tok");
      } else {
        expect(frame).toContain("ctx ?/100k");
        stdin.write("/context 64000");
        await vi.waitFor(() => expect(frame).toContain("/context 64000"));
        stdin.write("\r");
        await vi.waitFor(() => expect(frame).toContain("ctx ?/64k"));
      }
    } finally {
      instance.unmount();
      vi.unstubAllEnvs();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("message queue", () => {
  it.each([true, false])("shows pending messages above the input and delivers them in order (tool call=%s)", async (useTool) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-message-queue-"));
    vi.stubEnv("BIGO_HOME", cwd);
    const session = new SessionStore("message-queue-test");
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 24 });
    let frame = "";
    stdout.on("data", (chunk) => {
      const output = stripVTControlCharacters(chunk.toString());
      if (output.trim()) frame = output;
    });
    const first = Promise.withResolvers<ProviderResponse>();
    const followUp = Promise.withResolvers<ProviderResponse>();
    const stream = vi.fn<Provider["stream"]>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(followUp.promise);
    const instance = render(createElement(App, {
      getProvider: () => ({ stream }),
      providerStatuses: [],
      initialProviderId: "custom",
      initialTheme: getTheme("midnight", cwd)!,
      cwd,
      buildPrompt: () => "test system prompt",
      session,
      initialModel: "test-model",
      initialPermissionMode: "plan",
      alternateScreen: useTool,
      maxSteps: 3,
      suggestionsEnabled: false,
      learningEnabled: false,
      resumed: false,
    }), { stdin, stdout, debug: true, interactive: true, patchConsole: false });

    try {
      await vi.waitFor(() => expect(frame).toContain("Type a message"));
      stdin.write("Initial task");
      await vi.waitFor(() => expect(frame).toContain("Initial task"));
      stdin.write("\r");
      await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1));

      stdin.write("First follow-up");
      await vi.waitFor(() => expect(frame).toContain("First follow-up"));
      stdin.write("\r");
      await vi.waitFor(() => expect(frame).toContain("Queued messages (1)"));
      stdin.write("Second follow-up");
      await vi.waitFor(() => expect(frame).toContain("Second follow-up"));
      stdin.write("\r");
      await vi.waitFor(() => expect(frame).toContain("Queued messages (2)"));
      expect(frame.indexOf("First follow-up")).toBeLessThan(frame.indexOf("Second follow-up"));
      expect(frame.indexOf("Second follow-up")).toBeLessThan(frame.indexOf("Enter to queue a message"));
      expect(stream).toHaveBeenCalledTimes(1);

      first.resolve(useTool
        ? { content: "", toolCalls: [{ id: "read", type: "function", function: { name: "list_files", arguments: "{}" } }] }
        : { content: "Initial reply", toolCalls: [] });
      await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
      const messages = stream.mock.calls[1][1];
      const firstFollowUpIndex = messages.findIndex((message) => message.content === "First follow-up");
      expect(messages[firstFollowUpIndex - 1]).toMatchObject(useTool
        ? { role: "tool", tool_call_id: "read" }
        : { role: "assistant", content: "Initial reply" });
      expect(messages.slice(firstFollowUpIndex, firstFollowUpIndex + 2)).toMatchObject([
        { role: "user", content: "First follow-up" },
        { role: "user", content: "Second follow-up" },
      ]);
      await vi.waitFor(() => expect(frame).not.toContain("Queued messages"));

      followUp.resolve({ content: "Follow-ups handled", toolCalls: [] });
      await vi.waitFor(() => expect(frame).toContain("Follow-ups handled"));
      expect(session.loadContextMessages().filter((message) => message.role === "user").map((message) => message.content))
        .toEqual(["Initial task", "First follow-up", "Second follow-up"]);
    } finally {
      instance.unmount();
      vi.unstubAllEnvs();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

function renderWorkflow(stream: Provider["stream"], alternateScreen = true, columns = 100, backgroundTasks?: BackgroundTaskManager) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-tui-workflow-"));
  vi.stubEnv("BIGO_HOME", path.join(cwd, "state"));
  const session = new SessionStore("initial-session");
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns, rows: 24 });
  let frame = "";
  stdout.on("data", (chunk) => {
    const text = stripVTControlCharacters(chunk.toString());
    if (text.trim()) frame = text;
  });
  const instance = render(createElement(App, {
    getProvider: () => ({ stream }),
    providerStatuses: [],
    initialProviderId: "custom",
    initialTheme: getTheme("midnight", cwd)!,
    cwd,
    buildPrompt: () => "test system prompt",
    session,
    initialModel: "test-model",
    initialPermissionMode: "ask",
    alternateScreen,
    maxSteps: 4,
    backgroundTasks,
    suggestionsEnabled: false,
    learningEnabled: false,
    resumed: false,
  }), { stdin, stdout, debug: true, interactive: true, patchConsole: false });
  const waitFor = (text: string) => vi.waitFor(() => expect(frame).toContain(text));
  return {
    session,
    cwd,
    stdin,
    waitFor,
    frame: () => frame,
    click: (text: string) => {
      const lines = frame.split("\n");
      const row = lines.findIndex((line) => line.includes(text));
      expect(row).toBeGreaterThanOrEqual(0);
      const column = stringWidth(lines[row].slice(0, lines[row].indexOf(text)));
      stdin.write(`\x1b[<0;${column + 1};${row + 1}M`);
    },
    send: async (text: string) => {
      stdin.write(text);
      await waitFor(text);
      stdin.write("\r");
    },
    dispose: () => {
      instance.unmount();
      vi.unstubAllEnvs();
      fs.rmSync(cwd, { recursive: true, force: true });
    },
  };
}

describe("TUI workflow panels", () => {
  it("previews rewind without modifying files, supports cancel, and restores on confirmation", async () => {
    const ui = renderWorkflow(vi.fn());
    try {
      const store = new CheckpointStore(ui.session.id, ui.session.sessionsDir);
      const file = path.join(ui.cwd, "keep.txt");
      const added = path.join(ui.cwd, "added.txt");
      fs.writeFileSync(file, "original");
      ui.session.appendMessage({ role: "user", content: "Keep this prompt" });
      const first = store.newTurn("First edit", "edit_file", 1, 0, 1);
      store.captureFile(first, ui.cwd, "keep.txt");
      store.save(first);
      fs.writeFileSync(file, "changed");
      ui.session.appendMessage({ role: "user", content: "Remove first edit" });
      const second = store.newTurn("Second edit", "write_file", 2, 0, 2);
      store.captureFile(second, ui.cwd, "added.txt");
      store.save(second);
      fs.writeFileSync(added, "added later");
      ui.session.appendMessage({ role: "user", content: "Remove second edit" });
      await ui.waitFor("Type a message");
      await ui.send("/rewind");
      await ui.waitFor("#1 · First edit");
      ui.click("#1 · First edit");
      await ui.waitFor("Preview rewind to #1");
      await ui.waitFor("Keep 1 and remove 2 conversation message(s).");
      await ui.waitFor("Delete  added.txt");
      await ui.waitFor("Restore  keep.txt");
      expect(fs.readFileSync(file, "utf8")).toBe("changed");
      expect(ui.session.loadMessages()).toHaveLength(3);
      ui.click("[Back]");
      await ui.waitFor("Rewind session");
      ui.stdin.write("\x1b");
      await ui.waitFor("Type a message");
      expect(fs.existsSync(added)).toBe(true);

      await ui.send("/rewind 1");
      await ui.waitFor("Preview rewind to #1");
      ui.click("[Confirm rewind]");
      await ui.waitFor("Rewound to checkpoint #1");
      expect(fs.readFileSync(file, "utf8")).toBe("original");
      expect(fs.existsSync(added)).toBe(false);
      expect(ui.session.loadMessages().map((message) => message.content)).toEqual(["Keep this prompt"]);
      expect(store.list()).toEqual([]);
    } finally {
      ui.dispose();
    }
  });

  it("forwards a denial reason from approval review without writing the file", async () => {
    const stream = vi.fn<Provider["stream"]>()
      .mockResolvedValueOnce({
        content: "",
        toolCalls: [{
          id: "write", type: "function",
          function: { name: "write_file", arguments: JSON.stringify({ path: "demo.txt", content: "new line\n".repeat(60) }) },
        }],
      })
      .mockResolvedValueOnce({ content: "Stopped the edit.", toolCalls: [] });
    const ui = renderWorkflow(stream);
    try {
      await ui.waitFor("Type a message");
      await ui.send("Create demo");
      await ui.waitFor("Allow write_file");
      ui.click("[v] Review");
      await ui.waitFor("y Approve");
      ui.stdin.write("\x1b[6~");
      await ui.waitFor("Lines 17");
      ui.click("[Deny with reason]");
      await ui.waitFor("Reason for the agent");
      await ui.send("Use the existing file");
      await ui.waitFor("Stopped the edit.");
      expect(stream.mock.calls[1][1]).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "tool", content: expect.stringContaining("User reason: Use the existing file") }),
      ]));
      expect(fs.existsSync(path.join(ui.cwd, "demo.txt"))).toBe(false);
    } finally {
      ui.dispose();
    }
  });

  it("edits and removes queued messages before the provider receives them", async () => {
    const first = Promise.withResolvers<ProviderResponse>();
    const stream = vi.fn<Provider["stream"]>().mockReturnValueOnce(first.promise)
      .mockResolvedValue({ content: "Follow-up handled", toolCalls: [] });
    const ui = renderWorkflow(stream);
    try {
      await ui.waitFor("Type a message");
      await ui.send("Start work");
      await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
      await ui.send("Remove this");
      await ui.waitFor("Queued messages (1)");
      await ui.send("Original message");
      await ui.waitFor("Queued messages (2)");
      await ui.send("Move ahead");
      await ui.waitFor("Queued messages (3)");
      await ui.send("/queue");
      await ui.waitFor("Shift+↑↓ move");
      ui.stdin.write("\x1b[3~");
      await ui.waitFor("❯ Original message");
      ui.stdin.write("\r");
      await ui.waitFor("Edit queued message 1");
      await ui.waitFor("Original message");
      ui.stdin.write("\x15");
      await ui.waitFor("Replace the message");
      await ui.send("Revised message");
      await ui.waitFor("Shift+↑↓ move");
      ui.stdin.write("\x1b[B");
      await ui.waitFor("❯ Move ahead");
      ui.stdin.write("\x1b[1;2A");
      await vi.waitFor(() => expect(ui.frame().indexOf("❯ Move ahead")).toBeLessThan(ui.frame().indexOf("Revised message")));
      ui.stdin.write("\x1b");
      await ui.waitFor("Queued messages (2)");
      first.resolve({ content: "Initial reply", toolCalls: [] });
      await ui.waitFor("Follow-up handled");
      const delivered = stream.mock.calls[1][1].filter((message) => message.role === "user").map((message) => message.content);
      expect(delivered.slice(0, 3)).toEqual(["Start work", "Move ahead", "Revised message"]);
      expect(delivered).not.toContain("Remove this");
      expect(delivered).not.toContain("Original message");
    } finally {
      first.resolve({ content: "", toolCalls: [] });
      ui.dispose();
    }
  });

  it("switches sessions with Ctrl+R and restores the unsent draft", async () => {
    const ui = renderWorkflow(vi.fn());
    try {
      const second = new SessionStore("other-session");
      second.saveDraft("Other unsent text", ui.cwd);
      await ui.waitFor("Type a message");
      ui.stdin.write("Draft from the first session");
      await ui.waitFor("Draft from the first session");
      ui.stdin.write("\x12");
      await ui.waitFor("Resume session");
      await ui.waitFor("Draft · Other unsent text");
      ui.stdin.write("other-session");
      await ui.waitFor("Search: other-session");
      ui.stdin.write("\r");
      await ui.waitFor("❯ Other unsent text");
      expect(ui.session.loadDraft()).toBe("Draft from the first session");
      ui.stdin.write("\x12");
      await ui.waitFor("Resume session");
      ui.stdin.write("initial-session");
      await ui.waitFor("Search: initial-session");
      ui.stdin.write("\r");
      await ui.waitFor("❯ Draft from the first session");
    } finally {
      ui.dispose();
    }
  });

  it.each([false, true])("opens earlier turns from the outline (fullscreen=%s)", async (fullscreen) => {
    const stream = vi.fn<Provider["stream"]>()
      .mockResolvedValueOnce({ content: "First response.", toolCalls: [] })
      .mockResolvedValueOnce({ content: "Second response.", toolCalls: [] });
    const ui = renderWorkflow(stream, fullscreen);
    try {
      await ui.waitFor("Type a message");
      await ui.send("First prompt");
      await ui.waitFor("First response.");
      await ui.send("Second prompt");
      await ui.waitFor("Second response.");
      await ui.send("/turns");
      await ui.waitFor("Conversation turns");
      if (fullscreen) {
        ui.click("1 · First prompt");
      } else {
        ui.stdin.write("\x1b[B");
        await ui.waitFor("❯ 1 · First prompt");
        ui.stdin.write("\r");
      }
      await ui.waitFor(fullscreen ? "First prompt" : "Conversation turn");
      await ui.waitFor("First response.");
    } finally {
      ui.dispose();
    }
  });

  it("shows checkpoint changes and opens the selected file's diff", async () => {
    const ui = renderWorkflow(vi.fn());
    try {
      const store = new CheckpointStore(ui.session.id, ui.session.sessionsDir);
      const checkpoint = store.newTurn("Update the example", "edit_file");
      const file = path.join(ui.cwd, "example.txt");
      fs.writeFileSync(file, "before\n");
      store.captureFile(checkpoint, ui.cwd, "example.txt");
      store.captureFile(checkpoint, ui.cwd, "empty.txt");
      store.save(checkpoint);
      fs.writeFileSync(file, "after\n");
      fs.writeFileSync(path.join(ui.cwd, "empty.txt"), "");
      expect(workspaceChanges(store, checkpoint, ui.cwd)).toMatchObject([
        { path: "empty.txt", status: "added", additions: 0, deletions: 0 },
        { path: "example.txt", status: "modified", additions: 1, deletions: 1 },
      ]);
      await ui.waitFor("Type a message");
      await ui.send("/changes");
      await ui.waitFor("example.txt · modified · +1 -1");
      ui.click("example.txt · modified");
      await ui.waitFor("+after");
      ui.click("[Pin diff]");
      await ui.waitFor("Ctrl+P hide");
      await ui.waitFor("Type a message");
    } finally {
      ui.dispose();
    }
  });

  it("groups prompts and exposes the reply, fenced code, and exact shell command", () => {
    const entries: Entry[] = [
      { id: 1, kind: "user", text: "First task" },
      { id: 2, kind: "tool", name: "bash", command: "npm test -- --run", argsSummary: "npm test…", status: "done" },
      { id: 3, kind: "user", text: "[completion gate] Verify first." },
      { id: 4, kind: "assistant", text: "Use this.\n\n```ts\nconst ok = true;\n```" },
      { id: 5, kind: "user", text: "Second task" },
    ];
    expect(conversationTurns(entries).map(({ entries }) => entries.map(({ id }) => id))).toEqual([[1, 2, 4], [5]]);
    expect(copyChoices(entries).map(({ text }) => text)).toEqual([
      entries[3].text, "const ok = true;\n", "npm test -- --run",
    ]);
  });

  it("focuses a shell tool, expands its result, and copies its exact command", async () => {
    const command = "echo exact-shell-output";
    const stream = vi.fn<Provider["stream"]>().mockResolvedValueOnce({
      content: "",
      toolCalls: [{ id: "shell", type: "function", function: { name: "bash", arguments: JSON.stringify({ command }) } }],
    }).mockResolvedValueOnce({ content: "Shell reply.", toolCalls: [] });
    const copy = vi.spyOn(clipboard, "writeClipboardText").mockResolvedValue();
    const ui = renderWorkflow(stream);
    try {
      await ui.waitFor("Type a message");
      await ui.send("Run an example");
      await ui.waitFor("Allow bash");
      ui.click("[v] Review");
      await ui.waitFor("[Approve]");
      ui.click("[Approve]");
      await ui.waitFor("Shell reply.");
      ui.stdin.write("\x07");
      await ui.waitFor("b copy code");
      ui.stdin.write("\x1b[A");
      await ui.waitFor("Enter expand/collapse");
      ui.stdin.write("\r");
      await ui.waitFor("[exit 0]");
      ui.stdin.write("c");
      await vi.waitFor(() => expect(copy).toHaveBeenCalledWith(command));
      ui.stdin.write("\x1b");
      await ui.waitFor("Type a message");
    } finally {
      ui.dispose();
      copy.mockRestore();
    }
  });

  it("recalls a clicked prompt without sending it or replacing the current draft", async () => {
    const stream = vi.fn<Provider["stream"]>().mockResolvedValue({ content: "Got it.", toolCalls: [] });
    const ui = renderWorkflow(stream);
    try {
      await ui.waitFor("Type a message");
      await ui.send("An earlier prompt");
      await ui.waitFor("Got it.");
      ui.stdin.write("Keep this draft");
      await ui.waitFor("Keep this draft");
      ui.click("An earlier prompt");
      await ui.waitFor("e edit prompt");
      ui.stdin.write("e");
      await vi.waitFor(() => expect(ui.session.loadDraft()).toBe("Keep this draft\n\nAn earlier prompt"));
      expect(stream).toHaveBeenCalledTimes(1);
    } finally {
      ui.dispose();
    }
  });

  it("keeps a wide pinned log visible while typing and shows new output", async () => {
    const background = new BackgroundTaskManager();
    const task: BackgroundTaskInfo = {
      id: "bash-live",
      command: "demo server",
      status: "running",
      startedAt: Date.now(),
      output: "Initial log",
      backgrounded: true,
    };
    vi.spyOn(background, "list").mockImplementation(() => [task]);
    vi.spyOn(background, "get").mockImplementation((id) => id === task.id ? task : undefined);
    const ui = renderWorkflow(vi.fn(), true, 140, background);
    try {
      await ui.waitFor("Type a message");
      await ui.send("/pin");
      await ui.waitFor("Log · bash-live");
      ui.click("Log · bash-live");
      await ui.waitFor("Initial log");
      task.output += "\nNew log output";
      await ui.waitFor("New log output");
      ui.stdin.write("Still composing");
      await ui.waitFor("Still composing");
      expect(ui.frame()).toContain("New log output");
      ui.stdin.write("\x10");
      await vi.waitFor(() => expect(ui.frame()).not.toContain("New log output"));
      expect(ui.session.loadDraft()).toBe("Still composing");
    } finally {
      ui.dispose();
    }
  });
});

describe("component smoke renders", () => {
  it("renders a tool entry with a colored diff preview", async () => {
    const frame = await renderFrame(
      createElement(EntryView, {
        spinner: "⠋",
        entry: {
          id: 1,
          kind: "tool",
          name: "edit_file",
          argsSummary: '{"path":"m.js"}',
          status: "done",
          preview: "--- a/m.js\n+++ b/m.js\n@@ -1,1 +1,1 @@\n-return a - b;\n+return a + b;",
        },
      }),
    );
    expect(frame).toContain("edit_file");
    expect(frame).toContain("-return a - b;");
    expect(frame).toContain("+return a + b;");
  });

  it("renders the status bar with model, tokens and mode", async () => {
    const frame = await renderFrame(
      createElement(StatusBar, {
        running: true,
        elapsedMs: 3000,
        tick: 0,
        model: "openrouter/free",
        usage: { promptTokens: 4900, completionTokens: 300, costUsd: 0.0012 },
        permissionMode: "ask",
        width: 100,
      }),
    );
    expect(frame).toContain("Running… 3s");
    expect(frame).toContain("openrouter/free");
    expect(frame).toContain("ask");
    expect(frame).not.toContain("Ctrl+B");
  });

  it("status bar hints Ctrl+B only while a foreground bash is running", async () => {
    const frame = await renderFrame(
      createElement(StatusBar, {
        running: true,
        elapsedMs: 3000,
        tick: 0,
        model: "openrouter/free",
        usage: { promptTokens: 4900, completionTokens: 300 },
        permissionMode: "ask",
        bashRunning: true,
        width: 120,
      }),
    );
    expect(frame).toContain("Ctrl+B background");
    expect(frame).toContain("Ctrl+C to interrupt");
  });

  it("renders the todo panel with progress and active items", async () => {
    const store = {
      nextId: 9,
      items: [
        { id: 1, text: "Explore codebase", status: "completed" as const },
        { id: 2, text: "Implement feature", status: "in_progress" as const },
        { id: 3, text: "Run tests", status: "pending" as const },
        { id: 4, text: "Dropped idea", status: "cancelled" as const },
      ],
    };
    expect(todoProgress(store)).toEqual({ done: 1, live: 3 });
    const frame = await renderFrame(createElement(TodoPanel, { store, width: 80 }));
    expect(frame).toContain("▤ Tasks 1/3");
    expect(frame).toContain("▶ Implement feature");
    expect(frame).toContain("○ Run tests");
    expect(frame).not.toContain("Explore codebase");
    expect(frame).not.toContain("Dropped idea");
  });

  it("renders nothing when the todo list is empty", async () => {
    const frame = await renderFrame(
      createElement(TodoPanel, { store: { items: [], nextId: 1 }, width: 80 }),
    );
    expect(frame).not.toContain("▤");
  });

  it("seeds the todo panel from a resumed session on mount, before any prompt", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-todo-restart-"));
    const prevHome = process.env.AI_HARNESS_HOME;
    process.env.AI_HARNESS_HOME = home;
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 24 });
    let frame = "";
    stdout.on("data", (chunk) => {
      const out = stripVTControlCharacters(chunk.toString());
      if (out.trim()) frame = out;
    });
    let instance: ReturnType<typeof render> | undefined;
    try {
      const session = new SessionStore("todo-restart-tui");
      session.appendMessage({ role: "user", content: "do the work" });
      session.appendMessage({
        role: "assistant",
        content: null,
        tool_calls: [{
          id: "t1", type: "function",
          function: { name: "todo", arguments: JSON.stringify({ action: "add", text: "Survive restart" }) },
        }],
      });
      session.appendMessage({ role: "tool", content: "ok", tool_call_id: "t1", name: "todo" });
      // Pre-restart compaction must not lose todos either.
      session.appendCompaction(2, { role: "user", content: "summary" }, [{ role: "user", content: "continue" }]);

      instance = render(createElement(App, {
        getProvider: () => { throw new Error("seed should not need a provider"); },
        providerStatuses: [],
        initialProviderId: "custom",
        initialTheme: getTheme("midnight", "/tmp/todo-restart-project")!,
        cwd: "/tmp/todo-restart-project",
        buildPrompt: () => "",
        session,
        initialModel: "test-model",
        initialPermissionMode: "plan",
        alternateScreen: true,
        maxSteps: 1,
        resumed: true,
      }), { stdin, stdout, debug: true, interactive: true, patchConsole: false });
      await vi.waitFor(() => expect(frame).toContain("Survive restart"));
      expect(frame).toContain("▤ Tasks 0/1");
    } finally {
      instance?.unmount();
      if (prevHome === undefined) delete process.env.AI_HARNESS_HOME;
      else process.env.AI_HARNESS_HOME = prevHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("renders the subagent bar with selection, focus hints, and opened detail", async () => {
    const now = Date.now();
    const tasks: SubagentTaskSnapshot[] = [
      {
        id: "explore-1", type: "explore", description: "Scan the repo", prompt: "Scan the repo thoroughly",
        status: "running", background: true, withheldTools: [], startedAt: now - 3000,
        activity: "read_file src/auth.ts", toolCalls: 4,
        recentActivities: ["read_file src/auth.ts", "grep TODO"], partialText: "Found the entry point\nand traced the flow",
      },
      {
        id: "general-1", type: "general", description: "Write tests", prompt: "Write tests",
        status: "done", background: false, withheldTools: [], startedAt: now - 9000, endedAt: now - 1000,
        result: "All green", toolCalls: 2, recentActivities: [], partialText: "",
      },
    ];
    const focused = await renderFrame(createElement(SubagentBar, {
      tasks, focused: true, selectedId: "explore-1", openedId: "explore-1", width: 100,
    }));
    expect(focused).toContain("Subagents");
    expect(focused).toContain("1 running");
    expect(focused).toContain("↑↓ select · Enter view · x/Ctrl-C stop · Esc back to input");
    expect(focused).toContain("❯ ");
    expect(focused).toContain("explore");
    expect(focused).toContain("explore-1");
    expect(focused).toContain("running");
    expect(focused).toContain("Scan the repo");
    expect(focused).toContain("tool calls 4");
    expect(focused).toContain("background");
    expect(focused).toContain("grep TODO");
    expect(focused).toContain("traced the flow");
    expect(focused).toContain("general");
    expect(focused).toContain("done");

    const unfocused = await renderFrame(createElement(SubagentBar, {
      tasks, focused: false, selectedId: "explore-1", openedId: null, width: 100,
    }));
    expect(unfocused).toContain("↓ from input to jump here");
    expect(unfocused).not.toContain("traced the flow");
    expect(unfocused).not.toContain("tool calls ");
  });

  it("renders nothing in the subagent bar when there are no tasks", async () => {
    const frame = await renderFrame(createElement(SubagentBar, {
      tasks: [], focused: false, selectedId: null, openedId: null, width: 80,
    }));
    expect(frame).not.toContain("Subagents");
  });

  it("renders cache percent, cached tokens, write tokens and cost in the status bar", async () => {
    const frame = await renderFrame(
      createElement(StatusBar, {
        running: false,
        elapsedMs: 0,
        tick: 0,
        model: "gpt-5.5",
        providerId: "commandcode",
        usage: {
          promptTokens: 4900,
          completionTokens: 300,
          costUsd: 0.0012,
        },
        request: { model: "gpt-5.5", promptTokens: 4900, cachedTokens: 1862, cacheCreationTokens: 240 },
        permissionMode: "ask",
        width: 160,
      }),
    );
    expect(frame).toContain("cache 38%");
    expect(frame).toContain("(1.9k)");
    expect(frame).toContain("+240 write");
    expect(frame).toContain("$0.001200");
  });

  it("renders the ctx meter from the last step's prompt tokens", async () => {
    const frame = await renderFrame(
      createElement(StatusBar, {
        running: false,
        elapsedMs: 0,
        tick: 0,
        model: "gpt-5.5",
        usage: { promptTokens: 4900, completionTokens: 300 },
        request: { model: "gpt-5.5", promptTokens: 60_000 },
        contextWindow: 200_000,
        permissionMode: "ask",
        width: 160,
      }),
    );
    expect(frame).toContain("ctx 60k/200k (30%)");
  });

  it("keeps metrics visible in a narrow terminal and distinguishes estimates, unknown limits, and cache misses", async () => {
    const frame = await renderFrame(createElement(StatusBar, {
      running: true,
      compacting: true,
      elapsedMs: 0,
      tick: 0,
      model: "primary",
      request: { model: "fallback", promptTokens: 1200, estimated: true, cachedTokens: 0,
        thinking: { requested: "high", sent: "rejected" } },
      usage: { promptTokens: 18_000, completionTokens: 500 },
      thinkingLevel: "high",
      permissionMode: "ask",
      width: 52,
    }), 52);
    expect(frame).toContain("Compacting context window");
    expect(frame).toContain("ctx ~1.2k/?");
    expect(frame).toContain("cache 0% (0)");
    expect(frame).toContain("think:high rejected");
    expect(frame).not.toContain("200k");
  });
});
