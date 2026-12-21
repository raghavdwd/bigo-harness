import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { resolveWithin, walkFiles } from "./tools/paths.js";
import {
  CHECKPOINT_BASH_MAX_FILES,
  CHECKPOINT_MAX_FILE_BYTES,
  CHECKPOINT_MAX_FILES_PER_TURN,
  CHECKPOINT_MAX_TOTAL_BYTES,
  IGNORED_DIRS,
  MAX_WALK_DEPTH,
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
  startTranscriptCount?: number;
  /** Number of `clear` events before this turn; rewinds never cross epochs. */
  clearEpoch: number;
  at: string;
  /** First user prompt of the turn, truncated — shown in /rewind listings. */
  promptPreview: string;
  tool: string;
  files: CheckpointFileEntry[];
  /** True when this is a pre-bash tree snapshot (best-effort mtime/size diff). */
  isBash?: boolean;
  bashCommand?: string;
  /** Pre-bash walked paths (names only); restore sweeps only paths absent here. */
  bashExisting?: string[];
  /** True when the bash walk hit a cap — the created-file sweep is disabled. */
  bashTruncated?: boolean;
}

const META_FILE = "meta.json";

export interface CheckpointRestoreAction {
  path: string;
  kind: "restore" | "delete";
  source?: string;
  currentVersion: string;
  snapshotVersion?: string;
}

function fileVersion(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function hashRel(rel: string): string {
  return createHash("sha256").update(rel).digest("hex").slice(0, 16);
}

const BLOB_RE = /^[a-f0-9]{16}$/;

/** Confine a project-relative path, returning its normalized relative spelling or null. */
function confine(cwd: string, rel: string): string | null {
  try {
    const abs = resolveWithin(cwd, rel);
    const normalized = path.relative(fs.realpathSync(cwd), abs).split(path.sep).join("/");
    return normalized && normalized !== "." ? normalized : null;
  } catch {
    return null;
  }
}

function isValidMeta(parsed: unknown): parsed is CheckpointMeta {
  if (!parsed || typeof parsed !== "object") return false;
  const m = parsed as Record<string, unknown>;
  return (
    typeof m.id === "string" &&
    /^[a-f0-9]{8}$/.test(m.id) &&
    Number.isInteger(m.turnSeq) && (m.turnSeq as number) >= 1 &&
    Number.isInteger(m.startMessageCount) && (m.startMessageCount as number) >= 0 &&
    (m.startTranscriptCount === undefined || (Number.isInteger(m.startTranscriptCount) && (m.startTranscriptCount as number) >= 0)) &&
    Number.isInteger(m.clearEpoch) && (m.clearEpoch as number) >= 0 &&
    typeof m.at === "string" &&
    typeof m.promptPreview === "string" &&
    typeof m.tool === "string" &&
    Array.isArray(m.files) &&
    m.files.every((f) => {
      if (!f || typeof f !== "object") return false;
      const e = f as Record<string, unknown>;
      return (
        typeof e.rel === "string" && e.rel.length > 0 &&
        typeof e.existed === "boolean" &&
        Number.isFinite(e.size) && (e.size as number) >= 0 &&
        (e.blob === undefined || (typeof e.blob === "string" && BLOB_RE.test(e.blob)))
      );
    }) &&
    (m.isBash === undefined || typeof m.isBash === "boolean") &&
    (m.bashCommand === undefined || typeof m.bashCommand === "string") &&
    (m.bashExisting === undefined || (Array.isArray(m.bashExisting) && m.bashExisting.every((r) => typeof r === "string"))) &&
    (m.bashTruncated === undefined || typeof m.bashTruncated === "boolean")
  );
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
      // Single source of truth: seq/id come from the dir name
      // (<seq>-<id>), and the meta must agree with it.
      const match = /^(\d+)-([a-f0-9]{8})$/.exec(name);
      if (!match) continue;
      const seq = Number(match[1]);
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, name, META_FILE), "utf8")) as CheckpointMeta;
        if (isValidMeta(parsed) && parsed.turnSeq === seq && parsed.id === match[2]) {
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
    if (meta.files.length >= CHECKPOINT_MAX_FILES_PER_TURN) return;
    const normalized = confine(cwd, rel);
    if (!normalized) return;
    rel = normalized;
    if (meta.files.some((f) => f.rel === rel)) return;
    const absPath = resolveWithin(cwd, rel);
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
    // Manifest every walked path first: restore sweeps only files absent from
    // it, so capped-out pre-existing files are never deleted. A truncated
    // walk (file-count cap, or walkFiles' own cap) disables the sweep.
    const existing = new Set(rels);
    const known = new Set(meta.files.map((f) => f.rel));
    let truncated = rels.length >= CHECKPOINT_BASH_MAX_FILES;
    let count = 0;
    for (const rel of rels) {
      if (known.has(rel)) continue;
      if (count >= CHECKPOINT_BASH_MAX_FILES) {
        truncated = true;
        break;
      }
      const absPath = path.join(cwd, rel);
      let size: number;
      try {
        size = fs.statSync(absPath).size;
      } catch {
        continue;
      }
      if (size > CHECKPOINT_MAX_FILE_BYTES) continue;
      const total = meta.files.reduce((n, f) => n + f.size, 0);
      if (total + size > CHECKPOINT_MAX_TOTAL_BYTES) {
        truncated = true;
        break;
      }
      try {
        meta.files.push(this.copyIntoBlob(meta, absPath, rel));
        known.add(rel);
        count++;
      } catch {
        // best-effort
      }
    }
    // Files captured earlier this turn (e.g. by write_file) were not walked
    // yet when bash ran — they pre-existed at bash time too.
    for (const rel of known) existing.add(rel);
    meta.bashExisting = [...existing];
    meta.bashTruncated = truncated;
    meta.isBash = true;
    return true;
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
  newTurn(promptPreview: string, tool: string, startMessageCount = 0, clearEpoch = 0, startTranscriptCount?: number): CheckpointMeta {
    return {
      id: createHash("sha256")
        .update(`${this.sessionId}:${Date.now()}:${Math.random()}`)
        .digest("hex")
        .slice(0, 8),
      turnSeq: this.nextSeq(),
      startMessageCount,
      startTranscriptCount,
      clearEpoch,
      at: new Date().toISOString(),
      promptPreview: promptPreview.replace(/\s+/g, " ").trim().slice(0, 120),
      tool,
      files: [],
    };
  }

  private blobPath(meta: CheckpointMeta, blob: string): string | null {
    if (!BLOB_RE.test(blob)) return null;
    return path.join(this.turnDir(meta), "blobs", blob);
  }

  readSnapshot(meta: CheckpointMeta, entry: CheckpointFileEntry): Buffer | undefined {
    if (!entry.existed) return Buffer.alloc(0);
    const file = entry.blob && this.blobPath(meta, entry.blob);
    if (!file) return;
    try {
      return fs.readFileSync(file);
    } catch {
      return undefined;
    }
  }

  planRestore(metas: readonly CheckpointMeta[], cwd: string): CheckpointRestoreAction[] {
    const targets = new Map<string, { meta: CheckpointMeta; file: CheckpointFileEntry } | null>();
    const snapshots = metas.map((meta) => {
      const entries = new Map<string, CheckpointFileEntry>();
      for (const file of meta.files) {
        const rel = confine(cwd, file.rel);
        if (rel) entries.set(rel, file);
      }
      return { meta, entries };
    });
    const candidates = new Set<string>();
    if (metas.some((meta) => meta.isBash && !meta.bashTruncated)) {
      for (const rel of walkFiles(cwd)) candidates.add(rel);
      for (const { entries } of snapshots) {
        for (const rel of entries.keys()) {
          const dirs = rel.split("/").slice(0, -1);
          if (dirs.length <= MAX_WALK_DEPTH && dirs.every((dir) => !IGNORED_DIRS.has(dir))) candidates.add(rel);
        }
      }
    }
    for (const { meta, entries } of snapshots) {
      for (const [rel, file] of entries) if (!targets.has(rel)) targets.set(rel, { meta, file });
      if (!meta.isBash || meta.bashTruncated) continue;
      const existing = new Set(meta.bashExisting ?? entries.keys());
      for (const rel of candidates) if (!targets.has(rel) && !existing.has(rel)) targets.set(rel, null);
    }
    const actions: CheckpointRestoreAction[] = [];
    for (const [rel, snapshot] of [...targets].sort(([a], [b]) => a.localeCompare(b))) {
      const target = resolveWithin(cwd, rel);
      const current = fs.statSync(target, { throwIfNoEntry: false });
      const currentVersion = current ? fileVersion(current) : "";
      if (!snapshot?.file.existed) {
        if (current?.isFile()) actions.push({ path: rel, kind: "delete", currentVersion });
        continue;
      }
      const { meta, file } = snapshot;
      const source = file.blob && this.blobPath(meta, file.blob);
      const stat = source ? fs.statSync(source, { throwIfNoEntry: false }) : undefined;
      if (!source || !stat?.isFile() || stat.size > CHECKPOINT_MAX_FILE_BYTES || (current && !current.isFile())) {
        throw new Error(`Cannot restore ${rel} from checkpoint #${meta.turnSeq}.`);
      }
      if (current?.size === stat.size && fs.readFileSync(target).equals(fs.readFileSync(source))) continue;
      actions.push({ path: rel, kind: "restore", source, currentVersion, snapshotVersion: fileVersion(stat) });
    }
    return actions;
  }

  applyRestorePlan(actions: readonly CheckpointRestoreAction[], cwd: string): string[] {
    const files: string[] = [];
    for (const { path: rel, kind, source, currentVersion, snapshotVersion } of actions) {
      const target = resolveWithin(cwd, rel);
      const current = fs.statSync(target, { throwIfNoEntry: false });
      const snapshot = source ? fs.statSync(source, { throwIfNoEntry: false }) : undefined;
      if ((current ? fileVersion(current) : "") !== currentVersion ||
        (snapshot ? fileVersion(snapshot) : undefined) !== snapshotVersion) {
        throw new Error(`${rel} changed while applying the rewind. Open a fresh preview before retrying.`);
      }
      if (kind === "delete") {
        fs.unlinkSync(target);
      } else if (source) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(source, target);
      }
      files.push(rel);
    }
    return files;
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
    for (const entry of meta.files) {
      const rel = confine(cwd, entry.rel);
      if (!rel) continue;
      let absPath: string;
      try {
        absPath = resolveWithin(cwd, rel);
      } catch {
        continue;
      }
      try {
        if (entry.existed && entry.blob) {
          const src = this.blobPath(meta, entry.blob);
          if (!src || !isFile(src)) continue;
          fs.mkdirSync(path.dirname(absPath), { recursive: true });
          fs.copyFileSync(src, absPath);
          touched.push(rel);
        } else if (!entry.existed) {
          if (isFile(absPath)) {
            fs.unlinkSync(absPath);
            touched.push(rel);
          }
        }
      } catch {
        // best-effort per file
      }
    }
    if (meta.isBash && !meta.bashTruncated) {
      // Delete only files created since the snapshot (absent from its manifest).
      const existing = new Set(meta.bashExisting ?? meta.files.map((f) => f.rel));
      for (const rel of walkFiles(cwd)) {
        if (existing.has(rel)) continue;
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
