import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { editFile, grep, listFiles, readFile, writeFile } from "../src/tools/files.js";
import { resolveWithin } from "../src/tools/paths.js";

let dir: string;
let outside: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-test-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "harness-outside-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe("path safety", () => {
  it("rejects ../ escapes and absolute paths outside cwd", () => {
    expect(() => resolveWithin(dir, "../secret.txt")).toThrow(/escapes/);
    expect(() => resolveWithin(dir, path.join(outside, "x.txt"))).toThrow(/escapes/);
    expect(resolveWithin(dir, "a/b.txt")).toBe(path.join(fs.realpathSync(dir), "a/b.txt"));
  });

  it("rejects symlink escapes", () => {
    fs.writeFileSync(path.join(outside, "secret.txt"), "nope");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "link.txt"));
    expect(() => resolveWithin(dir, "link.txt")).toThrow(/escapes/);
  });
});

describe("file tools", () => {
  it("writes, reads, lists and greps", async () => {
    await writeFile.execute({ path: "src/a.ts", content: "const x = 42;\n" }, { cwd: dir });
    expect(fs.readFileSync(path.join(dir, "src/a.ts"), "utf8")).toContain("42");

    const read = await readFile.execute({ path: "src/a.ts" }, { cwd: dir });
    expect(read).toContain("const x = 42;");

    expect(await listFiles.execute({}, { cwd: dir })).toContain("src/a.ts");
    expect(await grep.execute({ pattern: "x = 42" }, { cwd: dir })).toContain("a.ts:1");
  });

  it("edit_file requires exactly one match", async () => {
    fs.writeFileSync(path.join(dir, "f.txt"), "dup dup");
    await expect(
      editFile.execute({ path: "f.txt", oldString: "dup", newString: "x" }, { cwd: dir }),
    ).rejects.toThrow(/occurs 2 times/);
    await expect(
      editFile.execute({ path: "f.txt", oldString: "dup", newString: "x" }, { cwd: dir }),
    ).rejects.toThrow(/more surrounding context/);
    await expect(
      editFile.execute({ path: "f.txt", oldString: "missing", newString: "x" }, { cwd: dir }),
    ).rejects.toThrow(/not found/);
  });
});
