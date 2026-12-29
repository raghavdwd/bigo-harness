import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgent } from "../src/agent/loop.js";
import type { Provider } from "../src/agent/types.js";
import { buildSystemPrompt } from "../src/prompt.js";
import {
  clearScratch,
  formatScratchList,
  listScratch,
  resolveScratchPath,
  SCRATCH_MAX_WRITE_BYTES,
} from "../src/scratch.js";
import { SessionStore } from "../src/session.js";
import { bash } from "../src/tools/bash.js";
import { scratchpad } from "../src/tools/scratchpad.js";
import { getToolDefinitions } from "../src/tools/registry.js";
import { BUILTIN_SUBAGENTS, READONLY_TOOL_NAMES } from "../src/subagents/registry.js";

let home: string;
let cwd: string;
let scratchDir: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-scratch-"));
  process.env.AI_HARNESS_HOME = home;
  cwd = path.join(home, "proj");
  fs.mkdirSync(cwd, { recursive: true });
  scratchDir = path.join(home, "scratch");
});
afterEach(() => {
  delete process.env.AI_HARNESS_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

const ctx = () => ({ cwd, scratchDir });

describe("scratch helpers", () => {
  it("confines paths to the scratch directory", () => {
    expect(resolveScratchPath(scratchDir, "notes/todo.md")).toBe(path.join(fs.realpathSync(scratchDir), "notes", "todo.md"));
    expect(() => resolveScratchPath(scratchDir, "../escape.txt")).toThrow(/escapes/);
    expect(() => resolveScratchPath(scratchDir, "/etc/passwd")).toThrow(/escapes/);
    expect(() => resolveScratchPath(scratchDir, "a/../../escape.txt")).toThrow(/escapes/);
  });

  it("lists, formats, and clears entries", () => {
    fs.mkdirSync(path.join(scratchDir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(scratchDir, "a.txt"), "hello");
    fs.writeFileSync(path.join(scratchDir, "sub", "b.txt"), "world!");
    const entries = listScratch(scratchDir);
    expect(formatScratchList(entries)).toBe("a.txt (5 bytes)\nsub/\nsub/b.txt (6 bytes)");
    expect(clearScratch(scratchDir)).toBe(3);
    expect(listScratch(scratchDir)).toEqual([]);
    expect(formatScratchList([])).toBe("(scratchpad empty)");
    expect(clearScratch(scratchDir)).toBe(0);
  });

  it("SessionStore exposes a per-session scratchDir next to the session file", () => {
    const s = new SessionStore("scratch-session");
    expect(s.scratchDir).toBe(path.join(home, "sessions", "scratch-session", "scratch"));
    expect(new SessionStore().scratchDir).not.toBe(s.scratchDir);
  });
});

describe("scratchpad tool", () => {
  it("lists a fresh scratchpad as empty and exposes its absolute path", async () => {
    expect(fs.existsSync(scratchDir)).toBe(false);
    const output = await scratchpad.execute({ action: "list" }, ctx());
    expect(output).toBe(`Scratchpad: ${fs.realpathSync(scratchDir)}\n(scratchpad empty)`);
  });

  it("makes the advertised directory available to the first shell command", async () => {
    expect(fs.existsSync(scratchDir)).toBe(false);
    const output = await bash.execute({ command: `test -d "${scratchDir.replaceAll("\\", "/")}"` }, ctx());
    expect(output).toContain("[exit 0]");
    expect(await scratchpad.execute({ action: "list" }, ctx())).toContain("(scratchpad empty)");
  });

  it("writes, reads, lists subdirs, and deletes", async () => {
    const out = await scratchpad.execute({ action: "write", path: "run/try.ts", content: "console.log(1)" }, ctx());
    expect(out).toContain(`Absolute path: ${path.join(fs.realpathSync(scratchDir), "run", "try.ts")}`);
    expect(await scratchpad.execute({ action: "read", path: "run/try.ts" }, ctx())).toBe("console.log(1)");
    expect(await scratchpad.execute({ action: "list" }, ctx())).toContain("run/try.ts");
    expect(await scratchpad.execute({ action: "list", path: "run" }, ctx())).toContain("try.ts");
    expect(await scratchpad.execute({ action: "delete", path: "run/try.ts" }, ctx())).toContain("Deleted");
    await expect(scratchpad.execute({ action: "read", path: "run/try.ts" }, ctx())).rejects.toThrow(/file not found: .+? Use scratchpad write/);
    await expect(scratchpad.execute({ action: "read", path: "run" }, ctx())).rejects.toThrow(/Not a file/);
    await expect(scratchpad.execute({ action: "list", path: "missing" }, ctx())).rejects.toThrow(/directory not found/);
  });

  it("rejects escapes, oversize writes, and missing scratch context", async () => {
    await expect(
      scratchpad.execute({ action: "write", path: "../evil.txt", content: "x" }, ctx()),
    ).rejects.toThrow(/escapes/);
    await expect(
      scratchpad.execute(
        { action: "write", path: "big.txt", content: "x".repeat(SCRATCH_MAX_WRITE_BYTES + 1) },
        ctx(),
      ),
    ).rejects.toThrow(/exceeds/);
    await expect(scratchpad.execute({ action: "list" }, { cwd })).rejects.toThrow(/not available/);
    await expect(scratchpad.execute({ action: "write", path: "x.txt" }, ctx())).rejects.toThrow(/requires content/);
  });

  it("agent loop round-trips through the scratchpad without touching the project", async () => {
    let calls = 0;
    const provider: Provider = {
      async stream() {
        calls++;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "s1",
                type: "function" as const,
                function: {
                  name: "scratchpad",
                  arguments: JSON.stringify({ action: "write", path: "note.md", content: "remember the milk" }),
                },
              },
            ],
          };
        }
        if (calls === 2) {
          return {
            content: "",
            toolCalls: [
              {
                id: "s2",
                type: "function" as const,
                function: {
                  name: "scratchpad",
                  arguments: JSON.stringify({ action: "read", path: "note.md" }),
                },
              },
            ],
          };
        }
        return { content: "done", toolCalls: [] };
      },
    };
    const session = new SessionStore("scratch-loop");
    const result = await runAgent({
      provider,
      model: "fake",
      cwd,
      task: "use the scratchpad",
      systemPrompt: buildSystemPrompt(cwd, { scratchDir: session.scratchDir }),
      permission: async () => false,
      readFiles: new Set(),
      session,
    });
    expect(result.text).toBe("done");
    expect(fs.readFileSync(path.join(session.scratchDir, "note.md"), "utf8")).toBe("remember the milk");
    expect(fs.existsSync(path.join(cwd, "note.md"))).toBe(false);
  });
});

describe("prompt + tool filtering", () => {
  it("adds the scratchpad section only when a scratch dir is given", () => {
    const withScratch = buildSystemPrompt(cwd, { scratchDir, includeMemory: false, includeSkills: false });
    expect(withScratch).toContain(`<scratchpad path="${scratchDir}">`);
    expect(buildSystemPrompt(cwd, { includeMemory: false, includeSkills: false })).not.toContain("<scratchpad");
  });

  it("is available to general subagents, not explore or background runs", () => {
    const general = BUILTIN_SUBAGENTS.find((d) => d.id === "general")!;
    const explore = BUILTIN_SUBAGENTS.find((d) => d.id === "explore")!;
    expect(general.tools).toContain("scratchpad");
    expect(explore.tools).not.toContain("scratchpad");
    // Background runs keep only READONLY tools, so scratchpad is withheld there too.
    expect(READONLY_TOOL_NAMES).not.toContain("scratchpad");
    const names = getToolDefinitions({ allowedTools: new Set(general.tools) }).map((t) => t.function.name);
    expect(names).toContain("scratchpad");
  });
});
