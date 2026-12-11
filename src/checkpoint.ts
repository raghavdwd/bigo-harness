import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { walkFiles } from "./tools/paths.js";
import {
  CHECKPOINT_BASH_MAX_FILES,
  CHECKPOINT_MAX_FILE_BYTES,
  CHECKPOINT_MAX_FILES_PER_TURN,
  CHECKPOINT_MAX_TOTAL_BYTES,
} from "./config/constants.js";

export interface CheckpointFileEntry {
  /** Project-relative path ("." = cwd itself for directory entries, which never occur). */
  rel: string;
  /** Shadow copy name under the checkpoint's dir; absent when the file did not exist. */
  blob?: string;
  existed: boolean;
  size: number;
}

export interface CheckpointMeta {
  id: string;
  /** Monotonic per-session sequence (1-based). */
  turnSeq: number;
  /** Context message count before this turn's user message (rewind target). */
  startMessageCount: number;
  at: string;
  /** First user prompt of the turn, truncated — shown in /rewind listings. */
  promptPreview: string;
  tool: string;
  files: CheckpointFileEntry[];
  /** True when this is a pre-bash tree snapshot (best-effort mtime/size diff). */
  isBash?: boolean;
  bashCommand?: string;
}

const META_FILE = "meta.json";

function hashRel(rel: string): string {
  return createHash("sha256").update(rel).digest("hex").slice(0, 16);
}

function isFile(path_: string): boolean {
  try {
    return fs.statSync(path_).isFile();
  } catch {
    return false;
  }
}

/**
 * Per-session file checkpoint store: shadow copies of every file the agent
 * is about to mutate, grouped into one checkpoint per user turn.
 *
 * Layout: <sessions>/<id>/checkpoints/<seq>-<id>/{meta.json, blobs/<hash>}
 *
 * A checkpoint captures each file's state *before* the turn's first mutation,
 * so restoring it undoes every write/edit/bash change made during that turn
 * (and later turns, when rewinding further back).
 */
export class CheckpointStore {
  readonly dir: string;

  constructor(readonly sessionId: string, sessionsDirParam: string) {
    this.dir = path.join(sessionsDirParam, sessionId, "checkpoints");
  }

  private turnDir(meta: Pick<CheckpointMeta, "turnSeq" | "id">): string {
    return path.join(this.dir, `${meta.turnSeq}-${meta.id}`);
  }

  /** All checkpoint metas, oldest first. Ignores partial/corrupt dirs. */
  list(): CheckpointMeta[] {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const metas: CheckpointMeta[] = [];
    for (const name of entries) {
      const metaFile = path.join(this.dir, name, META_FILE);
      try {
        const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8")) as CheckpointMeta;
        if (
          typeof parsed.id === "string" &&
          Number.isInteger(parsed.turnSeq) &&
          Array.isArray(parsed.files)
        ) {
          metas.push(parsed);
        }
      } catch {
        // skip partial checkpoint
      }
    }
    return metas.sort((a, b) => a.turnSeq - b.turnSeq);
  }

  latest(): CheckpointMeta | undefined {
    const all = this.list();
    return all[all.length - 1];
  }

  byId(id: string): CheckpointMeta | undefined {
    return this.list().find((m) => m.id === id);
  }

  /** Next free turn sequence (max existing + 1). */
  nextSeq(): number {
    const all = this.list();
    return all.length ? all[all.length - 1].turnSeq + 1 : 1;
  }

  private writeMeta(meta: CheckpointMeta): void {
    const dir = this.turnDir(meta);
    fs.mkdirSync(path.join(dir, "blobs"), { recursive: true });
    const tmp = path.join(dir, `${META_FILE}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
    fs.renameSync(tmp, path.join(dir, META_FILE));
  }

  private copyIntoBlob(meta: CheckpointMeta, absPath: string, rel: string): CheckpointFileEntry {
    const blob = hashRel(rel);
    fs.mkdirSync(path.join(this.turnDir(meta), "blobs"), { recursive: true });
    const dest = path.join(this.turnDir(meta), "blobs", blob);
    fs.copyFileSync(absPath, dest);
    return { rel, blob, existed: true, size: fs.statSync(dest).size };
  }

  /**
   * Capture the pre-edit state of `absPath` (project-relative `rel`) into the
   * turn checkpoint. No-op when the file was already captured this turn (keeps
   * the earliest state, which is what a rewind to before the turn needs) or
   * when caps are exhausted.
   */
  captureFile(meta: CheckpointMeta, cwd: string, rel: string): void {
    if (meta.files.some((f) => f.rel === rel)) return;
    if (meta.files.length >= CHECKPOINT_MAX_FILES_PER_TURN) return;
    const absPath = path.join(cwd, rel);
    if (!isFile(absPath)) {
      // Didn't exist (or is a directory/symlink we won't shadow): record absence
      // so a restore deletes a file the turn created.
      meta.files.push({ rel, existed: false, size: 0 });
      return;
    }
    let size = 0;
    try {
      size = fs.statSync(absPath).size;
    } catch {
      meta.files.push({ rel, existed: false, size: 0 });
      return;
    }
    if (size > CHECKPOINT_MAX_FILE_BYTES) return;
    const total = meta.files.reduce((n, f) => n + f.size, 0);
    if (total + size > CHECKPOINT_MAX_TOTAL_BYTES) return;
    try {
      meta.files.push(this.copyIntoBlob(meta, absPath, rel));
    } catch {
      // best-effort: a failed shadow copy must never block the edit itself
    }
  }

  /**
   * Snapshot the whole project tree (bounded) before a bash command: records
   * every file's current state the first time it is seen this turn, so any
   * file the command goes on to create/modify/delete can be restored.
   * Files created by the command are removed on restore via the tree scan in
   * `restoreBash` — see there. Returns true when a snapshot was taken.
   */
  captureTree(meta: CheckpointMeta, cwd: string): boolean {
    if (meta.isBash) return true;
    const rels = walkFiles(cwd);
    // Files already captured this turn (e.g. by an earlier write_file) are
    // covered too — the snapshot counts as taken if anything is covered.
    let covered = meta.files.length > 0;
    let count = 0;
    for (const rel of rels) {
      if (count >= CHECKPOINT_BASH_MAX_FILES) break;
      if (meta.files.some((f) => f.rel === rel)) continue;
      const absPath = path.join(cwd, rel);
      let size: number;
      try {
        size = fs.statSync(absPath).size;
      } catch {
        continue;
      }
      if (size > CHECKPOINT_MAX_FILE_BYTES) continue;
      const total = meta.files.reduce((n, f) => n + f.size, 0);
      if (total + size > CHECKPOINT_MAX_TOTAL_BYTES) break;
      try {
        meta.files.push(this.copyIntoBlob(meta, absPath, rel));
        count++;
        covered = true;
      } catch {
        // best-effort
      }
    }
    if (covered) {
      meta.isBash = true;
      return true;
    }
    return false;
  }

  /** Persist (or update) a turn checkpoint's meta. */
  save(meta: CheckpointMeta): void {
    try {
      this.writeMeta(meta);
    } catch {
      // best-effort
    }
  }

  /** Create a fresh turn checkpoint meta (not yet persisted). */
  newTurn(promptPreview: string, tool: string, startMessageCount = 0): CheckpointMeta {
    return {
      id: createHash("sha256")
        .update(`${this.sessionId}:${Date.now()}:${Math.random()}`)
        .digest("hex")
        .slice(0, 8),
      turnSeq: this.nextSeq(),
      startMessageCount,
      at: new Date().toISOString(),
      promptPreview: promptPreview.replace(/\s+/g, " ").trim().slice(0, 120),
      tool,
      files: [],
    };
  }

  private blobPath(meta: CheckpointMeta, blob: string): string {
    return path.join(this.turnDir(meta), "blobs", blob);
  }

  /**
   * Restore every file in `meta` to its captured state. Files the turn created
   * (recorded with existed:false) are deleted; bash snapshots additionally
   * delete files that are present now but were absent then (detected by tree
   * scan) — only within the bounded walk, and never for ignored dirs.
   * Returns the relative paths touched.
   */
  restore(meta: CheckpointMeta, cwd: string): string[] {
    const touched: string[] = [];
    const known = new Set(meta.files.map((f) => f.rel));
    for (const entry of meta.files) {
      const absPath = path.join(cwd, entry.rel);
      try {
        if (entry.existed && entry.blob) {
          const src = this.blobPath(meta, entry.blob);
          if (!isFile(src)) continue;
          fs.mkdirSync(path.dirname(absPath), { recursive: true });
          fs.copyFileSync(src, absPath);
          touched.push(entry.rel);
        } else if (!entry.existed) {
          if (isFile(absPath)) {
            fs.unlinkSync(absPath);
            touched.push(entry.rel);
          }
        }
      } catch {
        // best-effort per file
      }
    }
    if (meta.isBash) {
      // Delete files created since the snapshot that we didn't record.
      for (const rel of walkFiles(cwd)) {
        if (known.has(rel)) continue;
        const absPath = path.join(cwd, rel);
        try {
          if (isFile(absPath)) {
            fs.unlinkSync(absPath);
            touched.push(rel);
          }
        } catch {
          // best-effort
        }
      }
    }
    return touched;
  }

  /** Remove this checkpoint and all later ones (after a rewind past them). */
  pruneFrom(turnSeq: number): void {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const seq = Number.parseInt(name.split("-")[0], 10);
      if (Number.isInteger(seq) && seq >= turnSeq) {
        try {
          fs.rmSync(path.join(this.dir, name), { recursive: true, force: true });
        } catch {
          // best-effort
        }
      }
    }
  }
}
