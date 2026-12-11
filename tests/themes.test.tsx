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
import { EntryView } from "../src/tui/Transcript.js";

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

describe("summarizeArgs", () => {
  it("shows the search query instead of raw JSON for web_search", () => {
    expect(summarizeArgs("web_search", { query: "dbconnect mcp", numResults: 10 })).toBe('"dbconnect mcp"');
    expect(summarizeArgs("bash", { command: "npm test" })).toBe("npm test");
    expect(summarizeArgs("grep", { pattern: "TODO", path: "src" })).toBe("TODO in src");
    expect(summarizeArgs("read_file", { path: "a.ts" })).toBe("a.ts");
  });
});
