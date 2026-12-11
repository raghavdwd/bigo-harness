import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { globMatch } from "../src/tools/paths.js";
import { editFile, glob } from "../src/tools/files.js";
import { webFetch } from "../src/tools/web.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-glob-test-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function seed() {
  fs.mkdirSync(path.join(dir, "src", "deep"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "x");
  fs.writeFileSync(path.join(dir, "src", "b.test.ts"), "x");
  fs.writeFileSync(path.join(dir, "src", "deep", "c.test.ts"), "x");
  fs.writeFileSync(path.join(dir, "README.md"), "x");
  fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules", "pkg", "ignored.test.ts"), "x");
}

describe("globMatch", () => {
  it("handles ** at any depth", () => {
    expect(globMatch("src/a.ts", "src/**/*.ts")).toBe(true);
    expect(globMatch("src/b.test.ts", "src/**/*.ts")).toBe(true);
    expect(globMatch("src/deep/c.test.ts", "src/**/*.ts")).toBe(true);
    expect(globMatch("src/deep/c.test.ts", "**/*.test.ts")).toBe(true);
    expect(globMatch("a.test.ts", "**/*.test.ts")).toBe(true);
    expect(globMatch("src/a.ts", "**/*.test.ts")).toBe(false);
    expect(globMatch("x/y/z.txt", "**")).toBe(true);
    expect(globMatch("src/deep/c.ts", "src/**")).toBe(true);
  });

  it("keeps * within one segment and ? to one char", () => {
    expect(globMatch("README.md", "*.md")).toBe(true);
    expect(globMatch("src/a.ts", "*.ts")).toBe(false);
    expect(globMatch("src/a.ts", "src/*.ts")).toBe(true);
    expect(globMatch("src/deep/c.ts", "src/*.ts")).toBe(false);
    expect(globMatch("ab.ts", "?.ts")).toBe(false);
    expect(globMatch("a.ts", "?.ts")).toBe(true);
  });
});

describe("glob tool", () => {
  it("finds nested matches and skips ignored dirs", async () => {
    seed();
    const out = await glob.execute({ pattern: "**/*.test.ts" }, { cwd: dir });
    expect(out).toContain("src/b.test.ts");
    expect(out).toContain("src/deep/c.test.ts");
    expect(out).not.toContain("node_modules");
  });

  it("supports path scoping and bare filenames", async () => {
    seed();
    expect(await glob.execute({ pattern: "*.test.ts", path: "src" }, { cwd: dir })).toContain("b.test.ts");
    expect(await glob.execute({ pattern: "README.md" }, { cwd: dir })).toBe("README.md");
    expect(await glob.execute({ pattern: "*.md" }, { cwd: dir })).toBe("README.md");
  });

  it("returns (no matches) for nothing found", async () => {
    seed();
    expect(await glob.execute({ pattern: "*.nonexistent" }, { cwd: dir })).toBe("(no matches)");
  });
});

describe("edit_file guidance", () => {
  it("says what to do when oldString is not found", async () => {
    fs.writeFileSync(path.join(dir, "a.txt"), "line one\nline two\n");
    await expect(
      editFile.execute({ path: "a.txt", oldString: "nonexistent", newString: "x" }, { cwd: dir }),
    ).rejects.toThrow(/not found/);
    await expect(
      editFile.execute({ path: "a.txt", oldString: "nonexistent", newString: "x" }, { cwd: dir }),
    ).rejects.toThrow(/Copy it verbatim/);
  });

  it("says to add context when oldString matches multiple times", async () => {
    fs.writeFileSync(path.join(dir, "b.txt"), "dup\ndup\ndup\n");
    await expect(
      editFile.execute({ path: "b.txt", oldString: "dup", newString: "x" }, { cwd: dir }),
    ).rejects.toThrow(/more surrounding context/);
  });
});

describe("web_fetch URL guard", () => {
  const ctx = { cwd: dir, fetchFn: (async () => { throw new Error("should not be called"); }) as typeof fetch };

  it("refuses local and private URLs", async () => {
    await expect(webFetch.execute({ url: "http://localhost:3000/x" }, ctx)).rejects.toThrow(/Refusing/);
    await expect(webFetch.execute({ url: "http://127.0.0.1/x" }, ctx)).rejects.toThrow(/Refusing/);
    await expect(webFetch.execute({ url: "http://192.168.1.1/x" }, ctx)).rejects.toThrow(/Refusing/);
    await expect(webFetch.execute({ url: "http://10.0.0.5/x" }, ctx)).rejects.toThrow(/Refusing/);
  });

  it("refuses non-http schemes", async () => {
    await expect(webFetch.execute({ url: "file:///etc/passwd" }, ctx)).rejects.toThrow(/scheme/);
  });
});
