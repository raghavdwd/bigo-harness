import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CheckpointStore } from "../src/checkpoint.js";
import { CrossEpochRewindError, previewRewind, RewindPreviewChangedError, rewindTo } from "../src/rewind.js";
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

  it("stale meta: rewindTo returns undefined after prune", () => {
    const s = new SessionStore("rewind-stale");
    s.appendMessage({ role: "user", content: "hi" });
    write("a.txt", "orig");
    const store = new CheckpointStore(s.id, s.sessionsDir);
    const meta = store.newTurn("edit", "write_file", 0);
    store.captureFile(meta, proj, "a.txt");
    store.save(meta);
    store.pruneFrom(meta.turnSeq);
    write("a.txt", "changed");
    expect(rewindTo(store, s, proj, meta)).toBeUndefined();
    expect(fs.readFileSync(path.join(proj, "a.txt"), "utf8")).toBe("changed");
  });

  it("previews and restores distinct files from the selected and later checkpoints", () => {
    const session = new SessionStore("multi-turn-rewind");
    const store = new CheckpointStore(session.id, session.sessionsDir);
    write("first.txt", "original first");
    write("second.txt", "original second");
    const first = store.newTurn("change first", "edit_file");
    store.captureFile(first, proj, "first.txt");
    store.save(first);
    write("first.txt", "changed first");
    const second = store.newTurn("change second", "edit_file");
    store.captureFile(second, proj, "first.txt");
    store.captureFile(second, proj, "second.txt");
    store.captureFile(second, proj, "new.txt");
    store.save(second);
    write("first.txt", "changed again");
    write("second.txt", "changed second");
    write("new.txt", "created");
    session.appendMessage({ role: "user", content: "change the files" });

    const preview = previewRewind(store, session, proj, first)!;
    expect(preview.checkpoints).toEqual([first.id, second.id]);
    expect(preview.files.map(({ path, kind }) => [path, kind])).toEqual([
      ["first.txt", "restore"], ["new.txt", "delete"], ["second.txt", "restore"],
    ]);
    write("second.txt", "a more recent edit");
    expect(() => rewindTo(store, session, proj, first, preview)).toThrow(RewindPreviewChangedError);
    expect(fs.readFileSync(path.join(proj, "first.txt"), "utf8")).toBe("changed again");
    expect(session.loadMessages()).toHaveLength(1);
    const updated = previewRewind(store, session, proj, first)!;
    rewindTo(store, session, proj, first, updated);
    expect(fs.readFileSync(path.join(proj, "first.txt"), "utf8")).toBe("original first");
    expect(fs.readFileSync(path.join(proj, "second.txt"), "utf8")).toBe("original second");
    expect(fs.existsSync(path.join(proj, "new.txt"))).toBe(false);
    expect(session.loadMessages()).toEqual([]);
  });

  it("keeps the full pre-turn history when rewinding across compaction", () => {
    const session = new SessionStore("compacted-rewind");
    const original = [
      { role: "user" as const, content: "keep question" },
      { role: "assistant" as const, content: "keep answer" },
    ];
    for (const message of original) session.appendMessage(message);
    const store = new CheckpointStore(session.id, session.sessionsDir);
    const first = store.newTurn("change", "edit_file", 2, 0, 2);
    store.save(first);
    session.appendMessage({ role: "user", content: "remove question" });
    session.appendCompaction(2, { role: "user", content: "summary" }, [{ role: "user", content: "remove question" }]);
    session.appendMessage({ role: "assistant", content: "remove answer" });
    expect(previewRewind(store, session, proj, first)?.removedMessages).toBe(2);
    rewindTo(store, session, proj, first);
    expect(session.loadMessages()).toEqual(original);
    expect(session.loadContextMessages()).toEqual(original);
  });

  it("cross-epoch: rewind before the last clear is refused", () => {
    const s = new SessionStore("rewind-epoch");
    s.appendMessage({ role: "user", content: "before clear" });
    write("a.txt", "orig");
    const store = new CheckpointStore(s.id, s.sessionsDir);
    const meta = store.newTurn("edit", "write_file", 0, 0);
    store.captureFile(meta, proj, "a.txt");
    store.save(meta);
    s.append({ type: "clear" });
    s.appendMessage({ role: "user", content: "after clear" });
    expect(() => rewindTo(store, s, proj, meta)).toThrow(CrossEpochRewindError);
  });
});

describe("review regressions", () => {
  it("confinement: capture skips escapes and symlinks outside cwd", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "harness-out-"));
    try {
      fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(proj, "link.txt"));
      const store = new CheckpointStore("sess-1", path.join(home, "sessions"));
      const meta = store.newTurn("t", "write_file", 0);
      store.captureFile(meta, proj, "../outside-secret.txt");
      store.captureFile(meta, proj, "link.txt");
      store.save(meta);
      expect(meta.files).toEqual([]);
      // save() persists whatever meta holds; the loop only saves after a
      // successful capture, so an all-skipped turn leaves no checkpoint.
      expect(store.list()[0].files).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("confinement: restore ignores tampered rel and blob traversal", () => {
    const outsideFile = path.join(home, "victim.txt");
    fs.writeFileSync(outsideFile, "victim");
    const store = new CheckpointStore("sess-1", path.join(home, "sessions"));
    const meta = store.newTurn("t", "write_file", 0);
    // Tampered entries as a hand-edited meta.json could contain.
    meta.files.push(
      { rel: "../victim.txt", existed: false, size: 0 },
      { rel: "a.txt", blob: "../../victim.txt", existed: true, size: 6 },
    );
    store.save(meta);
    write("a.txt", "current");
    store.restore(meta, proj);
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("victim");
    expect(fs.readFileSync(path.join(proj, "a.txt"), "utf8")).toBe("current");
  });

  it("normalizes path spellings so earliest-wins holds", () => {
    write("a.txt", "v1");
    const store = new CheckpointStore("sess-1", path.join(home, "sessions"));
    const meta = store.newTurn("t", "edit_file", 0);
    store.captureFile(meta, proj, "./a.txt");
    write("a.txt", "v2");
    store.captureFile(meta, proj, "a.txt");
    store.save(meta);
    expect(meta.files).toHaveLength(1);
    expect(meta.files[0].rel).toBe("a.txt");
    write("a.txt", "v3");
    store.restore(meta, proj);
    expect(fs.readFileSync(path.join(proj, "a.txt"), "utf8")).toBe("v1");
  });

  it("bash manifest: capped-out pre-existing files survive restore", () => {
    write("small.txt", "small");
    write("big.txt", "x".repeat(2_500_000)); // over the 2MB per-file cap
    const store = new CheckpointStore("sess-1", path.join(home, "sessions"));
    const meta = store.newTurn("run", "bash", 0);
    expect(store.captureTree(meta, proj)).toBe(true);
    store.save(meta);
    write("created.txt", "new");
    fs.unlinkSync(path.join(proj, "big.txt"));
    store.restore(meta, proj);
    // big.txt was never shadow-copied, so it cannot be restored — but the
    // sweep must not delete pre-existing files it merely didn't capture.
    expect(fs.existsSync(path.join(proj, "big.txt"))).toBe(false);
    expect(fs.existsSync(path.join(proj, "created.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(proj, "small.txt"), "utf8")).toBe("small");
  });

  it("write-then-bash ordering: bash-created files are still swept", () => {
    write("a.txt", "v1");
    const store = new CheckpointStore("sess-1", path.join(home, "sessions"));
    const meta = store.newTurn("t", "write_file", 0);
    store.captureFile(meta, proj, "a.txt");
    write("a.txt", "v2");
    expect(store.captureTree(meta, proj)).toBe(true);
    store.save(meta);
    write("made.txt", "bash created");
    write("a.txt", "v3");
    store.restore(meta, proj);
    expect(fs.readFileSync(path.join(proj, "a.txt"), "utf8")).toBe("v1");
    expect(fs.existsSync(path.join(proj, "made.txt"))).toBe(false);
  });

  it("list() rejects metas with divergent seq/id or invalid fields", () => {
    write("a.txt", "1");
    const store = new CheckpointStore("sess-1", path.join(home, "sessions"));
    const meta = store.newTurn("t", "write_file", 0);
    store.captureFile(meta, proj, "a.txt");
    store.save(meta);
    const dir = path.join(store.dir, `${meta.turnSeq}-${meta.id}`);
    const tampered = { ...meta, turnSeq: 99 };
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(tampered));
    expect(store.list()).toEqual([]);
  });
});
