import fs from "node:fs";
import path from "node:path";
import { IGNORED_DIRS, MAX_WALK_DEPTH, MAX_WALK_FILES } from "../config/constants.js";
import { toPosixPath } from "../util.js";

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
  if (isOutside(realCwd, target)) {
    throw new Error(`Path escapes working directory: ${original}`);
  }
}

/**
 * True when `target` lies outside `cwd`. Bounded by a path separator so that
 * in-project names merely starting with `..` (e.g. `..foo.txt`) stay inside.
 */
export function isOutside(cwd: string, target: string): boolean {
  const rel = path.relative(cwd, target);
  if (path.isAbsolute(rel)) return true;
  if (rel === "..") return true;
  // `altsep` exists at runtime on Windows but is missing from @types/node.
  const altsep = (path as { altsep?: string | null }).altsep;
  const separators = altsep ? [path.sep, altsep] : [path.sep];
  return separators.some((sep) => rel.startsWith(`..${sep}`));
}

const REGEXP_SPECIALS = new Set(".+^${}()|[]\\".split(""));

function segmentToRegExp(seg: string): RegExp {
  let src = "^";
  for (const ch of seg) {
    if (ch === "*") src += "[^/]*";
    else if (ch === "?") src += "[^/]";
    else src += REGEXP_SPECIALS.has(ch) ? "\\" + ch : ch;
  }
  return new RegExp(src + "$");
}

/** Does a glob pattern match a `/`-joined relative path? `**` crosses directories, `*` stays in one segment, `?` matches one non-/ char. */
export function globMatch(pathStr: string, pattern: string): boolean {
  const pSegs = pattern.split("/");
  const tSegs = pathStr.split("/");
  const segRes = pSegs.map((s) => (s === "**" ? null : segmentToRegExp(s)));
  const matchFrom = (pi: number, ti: number): boolean => {
    if (pi === pSegs.length) return ti === tSegs.length;
    if (pSegs[pi] === "**") {
      // ** matches zero or more path segments.
      for (let k = ti; k <= tSegs.length; k++) {
        if (matchFrom(pi + 1, k)) return true;
      }
      return false;
    }
    if (ti >= tSegs.length) return false;
    return segRes[pi]!.test(tSegs[ti]) && matchFrom(pi + 1, ti + 1);
  };
  return matchFrom(0, 0);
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
      else if (e.isFile()) out.push(toPosixPath(path.relative(root, full)));
    }
  };
  visit(root, 0);
  return out;
}
