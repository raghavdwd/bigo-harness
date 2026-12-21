import fs from "node:fs";
import { spawn } from "node:child_process";
import { CHECKPOINT_MAX_FILE_BYTES } from "../config/constants.js";
import { getEnvValue } from "../config/env.js";
import { CheckpointStore, type CheckpointMeta } from "../checkpoint.js";
import { createUnifiedDiff } from "../tools/diff.js";
import { resolveWithin, walkFiles } from "../tools/paths.js";

export interface WorkspaceChange {
  path: string;
  status: "added" | "modified" | "deleted";
  diff: string;
  additions?: number;
  deletions?: number;
}

function readCurrent(cwd: string, rel: string): Buffer | null | undefined {
  try {
    const file = resolveWithin(cwd, rel);
    const stat = fs.statSync(file);
    if (stat.isFile() && stat.size <= CHECKPOINT_MAX_FILE_BYTES) return fs.readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
  }
  return undefined;
}

export function workspaceChanges(store: CheckpointStore, checkpoint: CheckpointMeta, cwd: string): WorkspaceChange[] {
  const snapshot = new Map(checkpoint.files.map((file) => [file.rel, file]));
  const paths = new Set(snapshot.keys());
  if (checkpoint.isBash && !checkpoint.bashTruncated && checkpoint.bashExisting) {
    const existing = new Set(checkpoint.bashExisting);
    for (const rel of walkFiles(cwd)) if (!existing.has(rel)) paths.add(rel);
  }
  const changes: WorkspaceChange[] = [];
  for (const rel of [...paths].sort()) {
    const entry = snapshot.get(rel);
    const before = entry ? store.readSnapshot(checkpoint, entry) : Buffer.alloc(0);
    const after = readCurrent(cwd, rel);
    if (before === undefined || after === undefined) continue;
    if (entry?.existed ? after?.equals(before) : after === null) continue;
    const status = !entry?.existed ? "added" : after === null ? "deleted" : "modified";
    if (before.includes(0) || after?.includes(0)) {
      changes.push({ path: rel, status, diff: "Binary file changed." });
      continue;
    }
    const diff = createUnifiedDiff(before.toString("utf8"), after?.toString("utf8") ?? "", rel);
    const lines = diff.split("\n").slice(2);
    changes.push({
      path: rel,
      status,
      diff: diff || (status === "modified" ? "File changed without a line diff." : `Empty file ${status}.`),
      additions: lines.filter((line) => line.startsWith("+")).length,
      deletions: lines.filter((line) => line.startsWith("-")).length,
    });
  }
  return changes;
}

export async function openWorkspaceFile(cwd: string, rel: string): Promise<void> {
  const editor = getEnvValue("VISUAL") ?? getEnvValue("EDITOR");
  if (!editor) throw new Error("Set VISUAL or EDITOR to open files.");
  const file = resolveWithin(cwd, rel);
  if (!fs.statSync(file).isFile()) throw new Error("The selected path is no longer a file.");
  await new Promise<void>((resolve, reject) => {
    const child = process.platform === "win32"
      ? spawn(editor, [file], { cwd, stdio: "inherit" })
      : spawn("bash", ["-c", `exec ${editor} "$1"`, "bigo-editor", file], { cwd, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Editor exited (${signal ?? code}).`));
    });
  });
}
