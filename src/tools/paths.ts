import fs from "node:fs";
import path from "node:path";
import { IGNORED_DIRS, MAX_WALK_DEPTH, MAX_WALK_FILES } from "../config/constants.js";

export { IGNORED_DIRS };

/** Resolve a user-supplied path inside cwd, rejecting escapes via `..`, absolute paths, and symlinks. */
export function resolveWithin(cwd: string, userPath: string): string {
  const realCwd = fs.realpathSync(cwd);
  const lexical = path.resolve(realCwd, userPath);
  assertInside(realCwd, lexical, userPath);

  // For non-existent targets, resolve symlinks on the nearest existing ancestor.
  let ancestor = lexical;
  const rest: string[] = [];
  while (!fs.existsSync(ancestor)) {
    rest.unshift(path.basename(ancestor));
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const real = fs.existsSync(ancestor)
    ? path.join(fs.realpathSync(ancestor), ...rest)
    : lexical;
  assertInside(realCwd, real, userPath);
  return real;
}

function assertInside(realCwd: string, target: string, original: string): void {
  const rel = path.relative(realCwd, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes working directory: ${original}`);
  }
}

/** Walk cwd (depth-limited), returning relative file paths. */
export function walkFiles(root: string, maxDepth = MAX_WALK_DEPTH): string[] {
  const out: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (depth > maxDepth || out.length >= MAX_WALK_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.isDirectory() && IGNORED_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) visit(full, depth + 1);
      else if (e.isFile()) out.push(path.relative(root, full));
    }
  };
  visit(root, 0);
  return out;
}
