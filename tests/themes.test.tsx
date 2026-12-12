import { createElement } from "react";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderToString } from "ink";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { summarizeArgs } from "../src/tui/state.js";
import { ThemeProvider } from "../src/tui/theme.js";
import {
  BUILTIN_THEMES,
  getTheme,
  isValidColor,
  listThemes,
  parseThemeObject,
} from "../src/tui/themes.js";
import { filterThemes, ThemePicker } from "../src/tui/ThemePicker.js";
import { EntryView, latestExpandableId, TranscriptViewport } from "../src/tui/Transcript.js";
import { InputBox } from "../src/tui/InputBox.js";
import { StatusBar } from "../src/tui/StatusBar.js";

function renderStripped(element: ReturnType<typeof createElement>): string {
  return renderToString(element, { columns: 100 }).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

let home: string;
let cwd: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-theme-home-"));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-theme-proj-"));
  env = { HOME: home, BIGO_HOME: path.join(home, ".bigo") };
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
});

function writeTheme(dir: string, file: string, data: unknown) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), JSON.stringify(data));
}

describe("built-in themes", () => {
  it("ships midnight/ember/dracula/matrix/mono with valid colors", () => {
    expect(BUILTIN_THEMES.map((t) => t.name)).toEqual(["midnight", "ember", "dracula", "matrix", "mono"]);
    for (const t of BUILTIN_THEMES) {
      for (const [k, v] of Object.entries(t.colors)) {
        expect(isValidColor(v), `${t.name}.${k}=${v}`).toBe(true);
      }
    }
  });
});

describe("custom theme files", () => {
  it("merges partial colors over defaults and ignores invalid values", () => {
    const t = parseThemeObject(
      { name: "ocean", label: "Ocean", colors: { accent: "#12b5e5", text: "not-a-color", bogusKey: "#fff" } },
      "ocean",
      "global",
    );
    expect(t.label).toBe("Ocean");
    expect(t.colors.accent).toBe("#12b5e5");
    expect(t.colors.text).toBe(BUILTIN_THEMES[0].colors.text);
  });

  it("loads global then project themes, project winning; flat format works", () => {
    writeTheme(path.join(home, ".bigo", "themes"), "ocean.json", {
      name: "ocean",
      label: "Ocean",
      colors: { accent: "#12b5e5" },
    });
    writeTheme(path.join(cwd, ".bigo", "themes"), "ocean.json", { accent: "#ff0000" });

    const themes = listThemes(cwd, env);
    const ocean = themes.find((t) => t.name === "ocean");
    expect(ocean?.source).toBe("project");
    expect(ocean?.colors.accent).toBe("#ff0000");
    expect(getTheme("OCEAN", cwd, env)?.name).toBe("ocean");
    expect(getTheme("missing", cwd, env)).toBeUndefined();
  });

  it("project theme can override a built-in", () => {
    writeTheme(path.join(cwd, ".bigo", "themes"), "midnight.json", { accent: "#abcdef" });
    const t = getTheme("midnight", cwd, env);
    expect(t?.source).toBe("project");
    expect(t?.colors.accent).toBe("#abcdef");
  });
});

describe("themed rendering", () => {
  it("renders user and tool entries under a named theme", () => {
    const theme = getTheme("dracula", cwd, env)!;
    const out = renderToString(
      createElement(
        ThemeProvider,
        { theme },
        createElement(EntryView, {
          spinner: "⠋",
          width: 80,
          entry: { id: 1, kind: "user", text: "hello theme" },
        }),
        createElement(EntryView, {
          spinner: "⠋",
          width: 80,
          entry: {
            id: 2,
            kind: "tool",
            name: "edit_file",
            argsSummary: "main.ts",
            status: "done",
            preview: "--- a/main.ts\n+++ b/main.ts\n@@ -1,1 +1,1 @@\n-old line\n+new line",
          },
        }),
      ),
      { columns: 80 },
    ).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    expect(out).toContain("hello theme");
    expect(out).toContain("edit_file");
    expect(out).toContain("-old line");
    expect(out).toContain("+new line");
  });
});

describe("theme picker", () => {
  it("filters by name/label and renders the list with the current marked", () => {
    expect(filterThemes(BUILTIN_THEMES, "dra").map((t) => t.name)).toEqual(["dracula"]);
    expect(filterThemes(BUILTIN_THEMES, "warm")).toEqual([]);

    const out = renderStripped(
      createElement(ThemePicker, {
        themes: BUILTIN_THEMES,
        currentThemeName: "midnight",
        onSelect: () => {},
        onClose: () => {},
        width: 100,
      }),
    );
    expect(out).toContain("Select theme");
    expect(out).toContain("midnight");
    expect(out).toContain("dracula");
    expect(out).toContain("✓");
  });
});

describe("tool result expansion", () => {
  const entry = {
    id: 9,
    kind: "tool" as const,
    name: "web_search",
    argsSummary: '"gamma thing"',
    status: "done" as const,
    result: "FULLRESULTXYZ\nsecond line",
    resultPreview: "FULLRESULTXYZ",
  };

  it("hides the result by default with a ctrl+o hint", () => {
    const out = renderStripped(
      createElement(EntryView, { spinner: "⠋", width: 80, entry, showExpandHint: true }),
    );
    expect(out).not.toContain("FULLRESULTXYZ");
    expect(out).toContain("ctrl+o to see full result");
  });

  it("shows no hint line unless this is the latest completed tool call", () => {
    const out = renderStripped(createElement(EntryView, { spinner: "⠋", width: 80, entry }));
    expect(out).not.toContain("FULLRESULTXYZ");
    expect(out).not.toContain("ctrl+o to see full result");

    const first = { ...entry, id: 1 };
    const second = { ...entry, id: 2 };
    const running = { ...entry, id: 3, status: "running" as const };
    // Active entries win over static ones; a running last entry doesn't steal the hint.
    expect(latestExpandableId([first], [second, running])).toBe(2);
    expect(latestExpandableId([], [])).toBeUndefined();

    const frame = renderStripped(
      createElement(TranscriptViewport, {
        entries: [],
        active: [first, second],
        spinner: "⠋",
        width: 80,
        offset: 0,
      }),
    );
    expect(frame.split("ctrl+o to see full result")).toHaveLength(2);
  });

  it("hints Ctrl+B on a running bash card only", () => {
    const runningBash = { ...entry, name: "bash", argsSummary: "sleep 10", status: "running" as const, result: undefined, resultPreview: undefined };
    const out = renderStripped(createElement(EntryView, { spinner: "⠋", width: 80, entry: runningBash }));
    expect(out).toContain("⠋ $ bash");
    expect(out).toContain("Ctrl+B to background");

    const narrowOut = renderToString(
      createElement(EntryView, { spinner: "⠋", width: 26, entry: runningBash }),
      { columns: 26 },
    );
    expect(narrowOut.trim().split("\n")).toHaveLength(1);
    expect(narrowOut).toContain("Ctrl+B");

    const doneBash = { ...runningBash, status: "done" as const, result: "ok", resultPreview: "ok" };
    const doneOut = renderStripped(createElement(EntryView, { spinner: "⠋", width: 80, entry: doneBash }));
    expect(doneOut).not.toContain("Ctrl+B to background");
  });

  it("shows a collapsed bash card as one truncated line; expanded reveals command and output", () => {
    const command = `git status ${"x".repeat(180)} TAILMARKER`;
    const bashDone = {
      ...entry,
      name: "bash",
      argsSummary: command,
      status: "done" as const,
      preview: `$ ${command}`,
      result: `$ ${command}\nbash-output-marker`,
      resultPreview: `$ ${command}`,
    };
    const collapsed = renderStripped(createElement(EntryView, { spinner: "⠋", width: 40, entry: bashDone }));
    expect(collapsed.split("\n").filter((l) => l.trim())).toHaveLength(1);
    expect(collapsed).toContain("bash");
    expect(collapsed).toContain("…");
    expect(collapsed).not.toContain("TAILMARKER");
    expect(collapsed).not.toContain("bash-output-marker");

    const expandedOut = renderStripped(
      createElement(EntryView, { spinner: "⠋", width: 40, entry: bashDone, showFullResults: true }),
    );
    expect(expandedOut).toContain("TAILMARKER");
    expect(expandedOut).toContain("bash-output-marker");
  });

  it("shows the full result when expanded", () => {
    const out = renderStripped(
      createElement(EntryView, { spinner: "⠋", width: 80, entry, showFullResults: true }),
    );
    expect(out).toContain("FULLRESULTXYZ");
    expect(out).toContain("second line");
    expect(out).not.toContain("ctrl+o to see full result");
  });
});

describe("message backgrounds", () => {
  it("tints user messages with the theme color and leaves the input and status bar unfilled", async () => {
    const { default: chalk } = await import("chalk");
    const previousLevel = chalk.level;
    const theme = getTheme("dracula", cwd, env)!;
    const wrap = (el: ReturnType<typeof createElement>) => {
      chalk.level = 3;
      try {
        return renderToString(createElement(ThemeProvider, { theme }, el), { columns: 100 });
      } finally {
        chalk.level = previousLevel;
      }
    };

    const user = wrap(
      createElement(EntryView, {
        spinner: "⠋",
        width: 80,
        entry: { id: 1, kind: "user", text: "hello\nsecond line" },
      }),
    );
    const input = wrap(
      createElement(InputBox, {
        disabled: false,
        placeholder: "Type a message",
        onSubmit: () => {},
        onExit: () => {},
      }),
    );
    const status = wrap(
      createElement(StatusBar, {
        running: false,
        elapsedMs: 0,
        tick: 0,
        model: "m",
        providerId: "openrouter",
        usage: { promptTokens: 0, completionTokens: 0 },
        permissionMode: "ask",
        width: 100,
      }),
    );
    const tintedRows = user.split("\n").filter((line) => line.includes("\x1b[48;2;52;46;72m"));
    expect(tintedRows).toHaveLength(2);
    expect(tintedRows[0]).toContain("hello");
    expect(tintedRows[1]).toContain("second line");
    expect(tintedRows[0].replace(/\x1b\[[0-9;]*m/g, "").length).toBeLessThan(20);
    for (const [label, out] of [
      ["input", input],
      ["status", status],
    ] as const) {
      expect(out, label).not.toMatch(/\x1b\[48[;0-9]*m/);
    }
  });
});

describe("status bar thinking indicator", () => {
  const bar = (thinkingLevel?: "off" | "low" | "medium" | "high") =>
    renderStripped(
      createElement(StatusBar, {
        running: false,
        elapsedMs: 0,
        tick: 0,
        model: "m",
        providerId: "openrouter",
        usage: { promptTokens: 0, completionTokens: 0 },
        permissionMode: "ask",
        thinkingLevel,
        width: 100,
      }),
    );

  it("shows think:<level> only when thinking is not off", () => {
    expect(bar("high")).toContain("think:high");
    expect(bar("low")).toContain("think:low");
    expect(bar("off")).not.toContain("think:");
    expect(bar()).not.toContain("think:");
  });
});

describe("summarizeArgs", () => {
  it("shows the search query instead of raw JSON for web_search", () => {
    expect(summarizeArgs("web_search", { query: "dbconnect mcp", numResults: 10 })).toBe('"dbconnect mcp"');
    expect(summarizeArgs("bash", { command: "npm test" })).toBe("npm test");
    expect(summarizeArgs("grep", { pattern: "TODO", path: "src" })).toBe("TODO in src");
    expect(summarizeArgs("read_file", { path: "a.ts" })).toBe("a.ts");
    expect(summarizeArgs("skill", { name: "code-review" })).toBe("code-review");
  });
});
