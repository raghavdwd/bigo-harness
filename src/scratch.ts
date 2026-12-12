import fs from "node:fs";
import path from "node:path";
import { resolveWithin } from "./tools/paths.js";
import { toPosixPath } from "./util.js";

export const SCRATCH_MAX_WRITE_BYTES = 1_000_000;

export function ensureScratchDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return fs.realpathSync(dir);
}

/** Resolve a scratch-relative path, confined to the scratch directory. */
export function resolveScratchPath(dir: string, userPath: string): string {
  return resolveWithin(ensureScratchDir(dir), userPath);
}

export interface ScratchEntry {
  path: string;
  size: number;
  directory: boolean;
}

export function listScratch(dir: string): ScratchEntry[] {
  if (!fs.existsSync(dir)) return [];
  const out: ScratchEntry[] = [];
  const visit = (current: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const full = path.join(current, e.name);
      const rel = toPosixPath(path.relative(dir, full));
      if (e.isDirectory()) {
        out.push({ path: rel, size: 0, directory: true });
        visit(full);
      } else if (e.isFile()) {
        out.push({ path: rel, size: fs.statSync(full).size, directory: false });
      }
    }
  };
  visit(dir);
  return out;
}

/** Remove every entry inside the scratch dir (the dir itself stays). Returns entries removed. */
export function clearScratch(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  const removed = listScratch(dir).length;
  for (const name of fs.readdirSync(dir)) {
    fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
  return removed;
}

export function formatScratchList(entries: ScratchEntry[]): string {
  if (!entries.length) return "(scratchpad empty)";
  return entries
    .map((e) => (e.directory ? `${e.path}/` : `${e.path} (${e.size} bytes)`))
    .join("\n");
}
