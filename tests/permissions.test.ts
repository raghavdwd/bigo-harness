import { createElement } from "react";
import fs from "node:fs";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import os from "node:os";
import path from "node:path";
import { renderToString } from "ink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addBashAllowRule,
  createPermissionFn,
  decidePermission,
  DEFAULT_PERMISSION_MODE,
  loadBashAllowlist,
  nextPermissionMode,
  parsePermissionMode,
  permissionCategory,
  removeBashAllowRule,
} from "../src/permissions.js";
import { PermissionsPicker } from "../src/tui/PermissionsPicker.js";

const none = new Set<string>();

it.each(["abort", "SIGINT"])("closes a pending readline permission on %s", async (event) => {
  const controller = new AbortController();
  const rl = readline.createInterface({ input: new PassThrough(), output: new PassThrough() });
  const closed = vi.fn();
  rl.on("close", closed);
  const create = vi.spyOn(readline, "createInterface").mockReturnValue(rl);
  try {
    const permission = createPermissionFn(() => "ask", () => controller.abort());
    const pending = permission({ toolName: "write_file", args: {}, signal: controller.signal });
    if (event === "SIGINT") rl.emit("SIGINT");
    else controller.abort();
    expect(await pending).toBe(false);
    expect(controller.signal.aborted).toBe(true);
    expect(closed).toHaveBeenCalledOnce();
  } finally {
    create.mockRestore();
    rl.close();
  }
});

describe("DEFAULT_PERMISSION_MODE", () => {
  it("is yolo (startup default in every interface)", () => {
    expect(DEFAULT_PERMISSION_MODE).toBe("yolo");
  });
});

describe("parsePermissionMode", () => {
  it("accepts canonical names and aliases", () => {
    expect(parsePermissionMode("ask")).toBe("ask");
    expect(parsePermissionMode("default")).toBe("ask");
    expect(parsePermissionMode("accept-edits")).toBe("accept-edits");
    expect(parsePermissionMode("Accept_Edits")).toBe("accept-edits");
    expect(parsePermissionMode("yolo")).toBe("yolo");
    expect(parsePermissionMode("bypass")).toBe("yolo");
    expect(parsePermissionMode("auto")).toBe("yolo");
    expect(parsePermissionMode("plan")).toBe("plan");
    expect(parsePermissionMode("read-only")).toBe("plan");
    expect(parsePermissionMode("nope")).toBeUndefined();
    expect(parsePermissionMode("")).toBeUndefined();
  });
});

describe("nextPermissionMode", () => {
  it("cycles forward ask → accept-edits → yolo → plan → ask", () => {
    expect(nextPermissionMode("ask", 1)).toBe("accept-edits");
    expect(nextPermissionMode("accept-edits", 1)).toBe("yolo");
    expect(nextPermissionMode("yolo", 1)).toBe("plan");
    expect(nextPermissionMode("plan", 1)).toBe("ask");
  });

  it("cycles backward with Shift+Tab, wrapping", () => {
    expect(nextPermissionMode("ask", -1)).toBe("plan");
    expect(nextPermissionMode("yolo", -1)).toBe("accept-edits");
  });
});

describe("decidePermission", () => {
  it("always allows read-only tools", () => {
    for (const mode of ["ask", "accept-edits", "yolo", "plan"] as const) {
      expect(decidePermission(mode, "read_file", { path: "a.ts" }, none)).toBe("allow");
      expect(decidePermission(mode, "web_search", { query: "x" }, none)).toBe("allow");
    }
  });

  it("ask prompts for edits and bash", () => {
    expect(decidePermission("ask", "write_file", { path: "a" }, none)).toBe("prompt");
    expect(decidePermission("ask", "bash", { command: "ls" }, none)).toBe("prompt");
  });

  it("accept-edits allows edits but still prompts for bash", () => {
    expect(decidePermission("accept-edits", "edit_file", {}, none)).toBe("allow");
    expect(decidePermission("accept-edits", "multi_edit_file", {}, none)).toBe("allow");
    expect(decidePermission("accept-edits", "diagnostics", {}, none)).toBe("allow");
    expect(decidePermission("accept-edits", "bash", { command: "npm test" }, none)).toBe("prompt");
  });

  it("yolo allows everything; plan denies mutating tools", () => {
    expect(decidePermission("yolo", "bash", { command: "rm -rf x" }, none)).toBe("allow");
    expect(decidePermission("plan", "write_file", {}, none)).toBe("deny");
    expect(decidePermission("plan", "bash", { command: "ls" }, none)).toBe("deny");
  });

  it("session allowlist is per-category (edits shared, bash exact command)", () => {
    const allow = new Set(["edits"]);
    expect(decidePermission("ask", "write_file", {}, allow)).toBe("allow");
    expect(decidePermission("ask", "bash", { command: "npm test" }, allow)).toBe("prompt");

    const cmdAllow = new Set([permissionCategory("bash", { command: "npm test" })]);
    expect(cmdAllow.has("bash:npm test")).toBe(true);
    expect(decidePermission("ask", "bash", { command: "npm test" }, cmdAllow)).toBe("allow");
    expect(decidePermission("ask", "bash", { command: "npm run build" }, cmdAllow)).toBe("prompt");
  });
});

describe("persistent bash allowlist", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-allow-"));
    env = { BIGO_HOME: path.join(home, ".bigo") };
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it("round-trips rules, dedupes, trims and removes", () => {
    expect(loadBashAllowlist(env)).toEqual([]);
    expect(addBashAllowRule("  npm test  ", env)).toBe(true);
    expect(addBashAllowRule("npm test", env)).toBe(false);
    expect(addBashAllowRule("   ", env)).toBe(false);
    expect(loadBashAllowlist(env)).toEqual(["npm test"]);
    expect(removeBashAllowRule("npm test", env)).toBe(true);
    expect(removeBashAllowRule("npm test", env)).toBe(false);
    expect(loadBashAllowlist(env)).toEqual([]);
  });

  it("decidePermission allows exact persisted commands, but plan still denies", () => {
    const persistent = new Set(["npm test"]);
    expect(decidePermission("ask", "bash", { command: "npm test" }, none, persistent)).toBe("allow");
    expect(decidePermission("ask", "bash", { command: "npm test --watch" }, none, persistent)).toBe("prompt");
    expect(decidePermission("plan", "bash", { command: "npm test" }, none, persistent)).toBe("deny");
  });
});

describe("PermissionsPicker", () => {
  it("renders all modes with the current one checked", () => {
    const out = renderToString(
      createElement(PermissionsPicker, {
        currentMode: "ask",
        onSelect: () => {},
        onClose: () => {},
        width: 100,
      }),
      { columns: 100 },
    ).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    expect(out).toContain("Permission mode");
    expect(out).toContain("Accept edits");
    expect(out).toContain("YOLO (bypass)");
    expect(out).toContain("session only");
    expect(out).toContain("Plan (read-only)");
    expect(out).toContain("✓");
  });
});
