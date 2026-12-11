import { createElement } from "react";
import { renderToString } from "ink";
import { describe, expect, it } from "vitest";
import {
  decidePermission,
  parsePermissionMode,
  permissionCategory,
} from "../src/permissions.js";
import { PermissionsPicker } from "../src/tui/PermissionsPicker.js";

const none = new Set<string>();

describe("parsePermissionMode", () => {
  it("accepts canonical names and aliases", () => {
    expect(parsePermissionMode("ask")).toBe("ask");
    expect(parsePermissionMode("default")).toBe("ask");
    expect(parsePermissionMode("accept-edits")).toBe("accept-edits");
    expect(parsePermissionMode("Accept_Edits")).toBe("accept-edits");
    expect(parsePermissionMode("yolo")).toBe("yolo");
    expect(parsePermissionMode("bypass")).toBe("yolo");
    expect(parsePermissionMode("plan")).toBe("plan");
    expect(parsePermissionMode("read-only")).toBe("plan");
    expect(parsePermissionMode("nope")).toBeUndefined();
    expect(parsePermissionMode("")).toBeUndefined();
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
