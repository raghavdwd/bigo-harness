import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CheckpointStore } from "../src/checkpoint.js";
import { rewindTo } from "../src/rewind.js";
import { SessionStore } from "../src/session.js";

let home: string;
let proj: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-home-"));
  proj = fs.mkdtempSync(path.join(os.tmpdir(), "harness-proj-"));
  process.env.AI_HARNESS_HOME = home;
});
afterEach(() => {
  delete process.env.AI_HARNESS_HOME;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(proj, { recursive: true, force: true });
});

function write(rel: string, content: string): string {
  const abs = path.join(proj, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

describe("CheckpointStore", () => {
  it("captures pre-edit state and restores it, deleting created files", () => {
    write("a.txt", "before");
    const store = new CheckpointStore("sess-1", path.join(home, "sessions"));
    const meta = store.newTurn("edit things", "write_file", 3);
    store.captureFile(meta, proj, "a.txt");
    store.captureFile(meta, proj, "new.txt");
    store.save(meta);

    write("a.txt", "after");
    write("new.txt", "created");
    const touched = store.restore(meta, proj);
    expect(fs.readFileSync(path.join(proj, "a.txt"), "utf8")).toBe("before");
    expect(fs.existsSync(path.join(proj, "new.txt"))).toBe(false);
    expect(touched.sort()).toEqual(["a.txt", "new.txt"]);
  });

  it("keeps the earliest captured state within a turn", () => {
    write("a.txt", "v1");
    const store = new CheckpointStore("sess-1", path.join(home, "sessions"));
    const meta = store.newTurn("t", "edit_file", 0);
    store.captureFile(meta, proj, "a.txt");
    write("a.txt", "v2");
    store.captureFile(meta, proj, "a.txt");
    store.save(meta);
    write("a.txt", "v3");
    store.restore(meta, proj);
    expect(fs.readFileSync(path.join(proj, "a.txt"), "utf8")).toBe("v1");
  });

  it("lists, finds by seq/id, and prunes from a turn", () => {
    write("a.txt", "1");
    const store = new CheckpointStore("sess-1", path.join(home, "sessions"));
    const m1 = store.newTurn("one", "write_file", 0);
    store.captureFile(m1, proj, "a.txt");
    store.save(m1);
    const m2 = store.newTurn("two", "bash", 2);
    store.captureFile(m2, proj, "a.txt");
    store.save(m2);
    expect(store.list().map((m) => m.turnSeq)).toEqual([1, 2]);
    expect(store.latest()?.id).toBe(m2.id);
    expect(store.byId(m1.id)?.promptPreview).toBe("one");

    store.pruneFrom(2);
    expect(store.list().map((m) => m.turnSeq)).toEqual([1]);
  });

  it("bash tree snapshot restores deletions and removes created files", () => {
    write("keep.txt", "keep");
    write("del.txt", "gone soon");
    const store = new CheckpointStore("sess-1", path.join(home, "sessions"));
    const meta = store.newTurn("run tests", "bash", 0);
    expect(store.captureTree(meta, proj)).toBe(true);
    store.save(meta);

    fs.unlinkSync(path.join(proj, "del.txt"));
    write("created.txt", "new");
    write("keep.txt", "modified");
    store.restore(meta, proj);
    expect(fs.readFileSync(path.join(proj, "del.txt"), "utf8")).toBe("gone soon");
    expect(fs.readFileSync(path.join(proj, "keep.txt"), "utf8")).toBe("keep");
    expect(fs.existsSync(path.join(proj, "created.txt"))).toBe(false);
  });
});

describe("session rewind events", () => {
  it("truncateContext cuts context to the given message count", () => {
    const s = new SessionStore("rewind-sess");
    s.appendMessage({ role: "user", content: "one" });
    s.appendMessage({ role: "assistant", content: "two" });
    s.appendMessage({ role: "user", content: "three" });
    s.truncateContext(1);
    expect(s.loadContextMessages().map((m) => m.content)).toEqual(["one"]);
    expect(s.loadMessages().map((m) => m.content)).toEqual(["one"]);
  });

  it("rewindTo restores files and truncates context together", () => {
    const s = new SessionStore("rewind-sess-2");
    s.appendMessage({ role: "user", content: "edit it" });
    write("a.txt", "orig");
    const store = new CheckpointStore(s.id, s.sessionsDir);
    const meta = store.newTurn("edit it", "write_file", 0);
    store.captureFile(meta, proj, "a.txt");
    store.save(meta);
    write("a.txt", "changed");
    s.appendMessage({ role: "assistant", content: "done" });

    const outcome = rewindTo(store, s, proj, meta);
    expect(outcome?.restoredFiles).toEqual(["a.txt"]);
    expect(fs.readFileSync(path.join(proj, "a.txt"), "utf8")).toBe("orig");
    expect(s.loadContextMessages()).toEqual([]);
    expect(store.list()).toEqual([]);
  });
});
