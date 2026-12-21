import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { editFile, grep, listFiles, multiEditFile, readFile, writeFile } from "../src/tools/files.js";
import { isOutside, resolveWithin } from "../src/tools/paths.js";

let dir: string;
let outside: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-test-")));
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

  it("allows in-project names that merely start with two dots", async () => {
    expect(resolveWithin(dir, "..foo.txt")).toBe(path.join(fs.realpathSync(dir), "..foo.txt"));
    expect(resolveWithin(dir, "..hidden/config")).toBe(path.join(fs.realpathSync(dir), "..hidden/config"));
    expect(resolveWithin(dir, "..foo/../x.txt")).toBe(path.join(fs.realpathSync(dir), "x.txt"));

    await writeFile.execute({ path: "..foo.txt", content: "dotted" }, { cwd: dir });
    expect(await readFile.execute({ path: "..foo.txt" }, { cwd: dir })).toContain("dotted");
    await writeFile.execute({ path: "..hidden/config", content: "nested" }, { cwd: dir });
    expect(fs.readFileSync(path.join(dir, "..hidden/config"), "utf8")).toBe("nested");
  });

  it("still rejects real parent traversal", () => {
    expect(() => resolveWithin(dir, "..")).toThrow(/escapes/);
    expect(() => resolveWithin(dir, "..foo/../../outside.txt")).toThrow(/escapes/);
  });
});

describe("isOutside", () => {
  const cwd = path.resolve("/tmp/proj");

  it("only treats separator-bounded parents as outside", () => {
    expect(isOutside(cwd, path.join(cwd, "..foo.txt"))).toBe(false);
    expect(isOutside(cwd, path.join(cwd, "..foo/bar"))).toBe(false);
    expect(isOutside(cwd, path.join(cwd, "a/b"))).toBe(false);
    expect(isOutside(cwd, cwd)).toBe(false);
    expect(isOutside(cwd, path.resolve(cwd, ".."))).toBe(true);
    expect(isOutside(cwd, path.resolve(cwd, "../sibling"))).toBe(true);
    expect(isOutside(cwd, path.resolve("/tmp/elsewhere"))).toBe(true);
  });
});

describe("harness guards: write/edit verification", () => {
  it("blocks write_file overwriting an unread existing file", async () => {
    fs.writeFileSync(path.join(dir, "f.txt"), "original");
    await expect(writeFile.execute({ path: "f.txt", content: "new" }, { cwd: dir, readFiles: new Set() }))
      .rejects.toThrow(/write_file would overwrite unread file.*read_file.*edit_file/s);
    expect(fs.readFileSync(path.join(dir, "f.txt"), "utf8")).toBe("original");
    const readFiles = new Set([path.join(dir, "f.txt")]);
    await expect(writeFile.execute({ path: "f.txt", content: "new" }, { cwd: dir, readFiles })).resolves.toContain("verified");
  });
  it("verifies edit_file landed on disk and records read", async () => {
    fs.writeFileSync(path.join(dir, "f.txt"), "alpha");
    const readFiles = new Set([path.join(dir, "f.txt")]);
    const out = await editFile.execute({ path: "f.txt", oldString: "alpha", newString: "ALPHA" }, { cwd: dir, readFiles });
    expect(out).toContain("verified on disk");
    expect(fs.readFileSync(path.join(dir, "f.txt"), "utf8")).toBe("ALPHA");
  });
  it("rejects a no-op multi_edit_file", async () => {
    fs.writeFileSync(path.join(dir, "f.txt"), "alpha");
    await expect(multiEditFile.execute({ path: "f.txt", edits: [{ oldString: "alpha", newString: "alpha" }] }, { cwd: dir }))
      .rejects.toThrow(/no-op/);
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

  it("multi_edit_file applies several hunks in one call", async () => {
    fs.writeFileSync(path.join(dir, "f.txt"), "alpha\nbeta\ngamma\n");
    const out = await multiEditFile.execute(
      {
        path: "f.txt",
        edits: [
          { oldString: "alpha", newString: "ALPHA" },
          { oldString: "gamma", newString: "GAMMA" },
        ],
      },
      { cwd: dir },
    );
    expect(out).toContain("2 edits");
    expect(fs.readFileSync(path.join(dir, "f.txt"), "utf8")).toBe("ALPHA\nbeta\nGAMMA\n");
  });

  it("multi_edit_file is atomic: a failing edit writes nothing", async () => {
    const original = "alpha\nbeta\n";
    fs.writeFileSync(path.join(dir, "f.txt"), original);
    await expect(
      multiEditFile.execute(
        {
          path: "f.txt",
          edits: [
            { oldString: "alpha", newString: "ALPHA" },
            { oldString: "missing", newString: "x" },
          ],
        },
        { cwd: dir },
      ),
    ).rejects.toThrow(/edit 2 oldString not found/);
    expect(fs.readFileSync(path.join(dir, "f.txt"), "utf8")).toBe(original);
  });

  it("multi_edit_file rejects overlapping and ambiguous edits without writing", async () => {
    const original = "dup dup\nabcdef\n";
    fs.writeFileSync(path.join(dir, "f.txt"), original);
    await expect(
      multiEditFile.execute(
        {
          path: "f.txt",
          edits: [
            { oldString: "abc", newString: "x" },
            { oldString: "cde", newString: "y" },
          ],
        },
        { cwd: dir },
      ),
    ).rejects.toThrow(/overlap/);
    await expect(
      multiEditFile.execute(
        { path: "f.txt", edits: [{ oldString: "dup", newString: "x" }] },
        { cwd: dir },
      ),
    ).rejects.toThrow(/occurs 2 times/);
    await expect(
      multiEditFile.execute(
        { path: "f.txt", edits: [{ oldString: "abc", newString: "abc" }] },
        { cwd: dir },
      ),
    ).rejects.toThrow(/identical/);
    expect(fs.readFileSync(path.join(dir, "f.txt"), "utf8")).toBe(original);
  });
});
