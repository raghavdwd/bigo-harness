import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { GREP_MAX_MATCHES, MAX_GLOB_MATCHES, MAX_GREP_FILE_BYTES, MULTI_EDIT_MAX_EDITS } from "../config/constants.js";
import { countOccurrences, toPosixPath, truncate } from "../util.js";
import { createUnifiedDiff } from "./diff.js";
import { globMatch, resolveWithin, walkFiles } from "./paths.js";
import type { ToolContext, ToolSpec } from "./registry.js";

const readSchema = z.object({
  path: z.string().min(1),
  offset: z.number().int().positive().optional(),
  limit: z.number().int().positive().optional(),
});

export const readFile: ToolSpec = {
  name: "read_file",
  description:
    "Read a text file inside the working directory, returning line-numbered text. Use offset/limit (1-based lines) for large files. Required before edit_file on that file.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string" },
      offset: { type: "number", description: "1-based starting line" },
      limit: { type: "number", description: "max lines to return" },
    },
    required: ["path"],
  },
  schema: readSchema,
  requiresPermission: false,
  parallelSafe: true,
  async execute(raw, ctx: ToolContext) {
    const args = readSchema.parse(raw);
    const target = resolveWithin(ctx.cwd, args.path);
    if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
      throw new Error(`Not a file: ${args.path}`);
    }
    ctx.readFiles?.add(target);
    const lines = fs.readFileSync(target, "utf8").split("\n");
    const start = (args.offset ?? 1) - 1;
    const slice = lines.slice(start, args.limit ? start + args.limit : undefined);
    return truncate(slice.map((l, i) => `${start + i + 1}: ${l}`).join("\n"));
  },
};

export const listFiles: ToolSpec = {
  name: "list_files",
  description:
    "List files in the working directory (depth-limited, skips node_modules/.git/dist). Use to discover structure before reading specific files.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "subdirectory, default '.'" } },
  },
  schema: z.object({ path: z.string().optional() }),
  requiresPermission: false,
  parallelSafe: true,
  async execute(raw, ctx: ToolContext) {
    const args = z.object({ path: z.string().optional() }).parse(raw);
    const root = resolveWithin(ctx.cwd, args.path ?? ".");
    if (!fs.statSync(root).isDirectory()) throw new Error(`Not a directory: ${args.path}`);
    const files = walkFiles(root);
    return truncate(files.length ? files.join("\n") : "(empty)");
  },
};

const globSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().optional(),
});

export const glob: ToolSpec = {
  name: "glob",
  description:
    "Find files by name pattern inside the working directory (e.g. **/*.test.ts, src/**/*.tsx, package.json). `*` matches within one path segment, `**` crosses directories. Returns paths relative to the search root, up to 500 matches. Prefer this over list_files when you only need files matching a pattern.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "glob pattern, e.g. **/*.test.ts" },
      path: { type: "string", description: "subdirectory to search, default '.'" },
    },
    required: ["pattern"],
  },
  schema: globSchema,
  requiresPermission: false,
  parallelSafe: true,
  async execute(raw, ctx: ToolContext) {
    const args = globSchema.parse(raw);
    const root = resolveWithin(ctx.cwd, args.path ?? ".");
    if (!fs.statSync(root).isDirectory()) throw new Error(`Not a directory: ${args.path}`);
    const normalized = args.pattern.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!normalized || normalized.includes("\0")) throw new Error(`Invalid glob pattern: ${args.pattern}`);
    const all = walkFiles(root).map((p) => p.split(path.sep).join("/"));
    let matches = all.filter((p) => globMatch(p, normalized));
    // A bare filename like `*.ts` should also match nested files.
    if (matches.length === 0 && !normalized.includes("/")) {
      matches = all.filter((p) => globMatch(p.split("/").pop() ?? p, normalized));
    }
    if (!matches.length) return "(no matches)";
    const shown = matches.slice(0, MAX_GLOB_MATCHES);
    const footer = matches.length > MAX_GLOB_MATCHES ? `\n...[${matches.length - MAX_GLOB_MATCHES} more matches]` : "";
    return truncate(`${shown.join("\n")}${footer}`);
  },
};

/** `rg` prints absolute paths when given an absolute root; make them cwd-relative. */
export function relativizeRgLine(line: string, cwd: string): string {
  // On Windows the drive letter's colon comes first (C:\path:12:text) — skip it.
  const i = /^[A-Za-z]:[\\/]/.test(line) ? line.indexOf(":", 2) : line.indexOf(":");
  if (i <= 0) return line;
  const p = line.slice(0, i);
  if (!path.isAbsolute(p)) return line;
  return `${toPosixPath(path.relative(cwd, p))}:${line.slice(i + 1)}`;
}

/** Run ripgrep if available. Returns null when rg is missing (caller falls back to the JS walker). */
function tryRipgrep(pattern: string, root: string, cwd: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execFile(
      "rg",
      ["--line-number", "--no-heading", "--with-filename", "-e", pattern, "--", root],
      { cwd, timeout: 30_000, maxBuffer: 5 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resolve(
            stdout
              .split("\n")
              .filter(Boolean)
              .slice(0, GREP_MAX_MATCHES)
              .map((l) => relativizeRgLine(l, cwd))
              .join("\n"),
          );
          return;
        }
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return resolve(null);
        if ((err as { code?: number }).code === 1) return resolve(""); // rg: no matches
        reject(new Error(`ripgrep failed: ${String(stderr || err.message).slice(0, 300)}`));
      },
    );
  });
}

export const grep: ToolSpec = {
  name: "grep",
  description: `Search file contents with a regular expression, returning up to ${GREP_MAX_MATCHES} matches as path:line:text. Use to find symbols/strings instead of reading files blindly.`,
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string" },
      path: { type: "string", description: "file or subdirectory, default '.'" },
    },
    required: ["pattern"],
  },
  schema: z.object({ pattern: z.string().min(1), path: z.string().optional() }),
  requiresPermission: false,
  parallelSafe: true,
  async execute(raw, ctx: ToolContext) {
    const args = z.object({ pattern: z.string().min(1), path: z.string().optional() }).parse(raw);
    let regex: RegExp;
    try {
      regex = new RegExp(args.pattern);
    } catch {
      throw new Error(`Invalid regular expression: ${args.pattern}`);
    }
    const root = resolveWithin(ctx.cwd, args.path ?? ".");
    const rgOut = await tryRipgrep(args.pattern, root, ctx.cwd);
    if (rgOut !== null) return truncate(rgOut || "(no matches)");

    const candidates = fs.statSync(root).isFile()
      ? [toPosixPath(path.relative(ctx.cwd, root))]
      : walkFiles(root);
    const matches: string[] = [];
    for (const rel of candidates) {
      if (matches.length >= GREP_MAX_MATCHES) break;
      const full = path.join(ctx.cwd, rel);
      let text: string;
      try {
        if (fs.statSync(full).size > MAX_GREP_FILE_BYTES) continue;
        text = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      if (text.includes("\0")) continue;
      text.split("\n").forEach((line, i) => {
        if (regex.test(line) && matches.length < GREP_MAX_MATCHES) matches.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
    return truncate(matches.length ? matches.join("\n") : "(no matches)");
  },
};

const writeSchema = z.object({ path: z.string().min(1), content: z.string() });
export const writeFile: ToolSpec = {
  name: "write_file",
  description: "Create or overwrite a file inside the working directory. Requires permission.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
  },
  schema: writeSchema,
  requiresPermission: true,
  checkpointPaths: (raw) => [writeSchema.parse(raw).path],
  preview(raw, ctx: ToolContext) {
    const args = writeSchema.parse(raw);
    const target = resolveWithin(ctx.cwd, args.path);
    const oldText = fs.existsSync(target) && fs.statSync(target).isFile() ? fs.readFileSync(target, "utf8") : "";
    return createUnifiedDiff(oldText, args.content, args.path) || undefined;
  },
  async execute(raw, ctx: ToolContext) {
    const args = writeSchema.parse(raw);
    const target = resolveWithin(ctx.cwd, args.path);
    if (ctx.readFiles && fs.existsSync(target) && fs.statSync(target).isFile() && !ctx.readFiles.has(target)) {
      throw new Error(
        `write_file would overwrite unread file ${args.path}. Call read_file on it first, then use edit_file for a targeted change (or retry write_file now that it is read).`,
      );
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, args.content, "utf8");
    const onDisk = fs.readFileSync(target, "utf8");
    if (onDisk !== args.content) throw new Error(`write_file verification failed for ${args.path}: content on disk differs from what was written.`);
    ctx.readFiles?.add(target);
    return `Wrote ${args.content.length} chars to ${args.path} (verified on disk)`;
  },
};

const editSchema = z.object({
  path: z.string().min(1),
  oldString: z.string().min(1),
  newString: z.string(),
});
export const editFile: ToolSpec = {
  name: "edit_file",
  description: "Replace oldString with newString in a file. oldString must occur exactly once (include surrounding lines to disambiguate repeats, and copy it verbatim — including whitespace — from a recent read_file). Requires permission.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string" },
      oldString: { type: "string" },
      newString: { type: "string" },
    },
    required: ["path", "oldString", "newString"],
  },
  schema: editSchema,
  requiresPermission: true,
  checkpointPaths: (raw) => [editSchema.parse(raw).path],
  preview(raw, ctx: ToolContext) {
    const args = editSchema.parse(raw);
    const target = resolveWithin(ctx.cwd, args.path);
    const text = fs.readFileSync(target, "utf8");
    if (countOccurrences(text, args.oldString) !== 1) return undefined;
    return createUnifiedDiff(text, text.replace(args.oldString, args.newString), args.path) || undefined;
  },
  async execute(raw, ctx: ToolContext) {
    const args = editSchema.parse(raw);
    if (args.oldString === args.newString) throw new Error("oldString and newString are identical");
    const target = resolveWithin(ctx.cwd, args.path);
    if (ctx.readFiles && !ctx.readFiles.has(target)) {
      throw new Error(
        `edit_file requires reading ${args.path} first in this session; call read_file on it, then retry.`,
      );
    }
    const text = fs.readFileSync(target, "utf8");
    const n = countOccurrences(text, args.oldString);
    if (n === 0) {
      throw new Error(
        `edit_file: oldString not found in ${args.path}. Copy it verbatim from a recent read_file (watch whitespace/indentation), or the file may have changed since you read it — re-read and retry.`,
      );
    }
    if (n > 1) {
      throw new Error(
        `edit_file: oldString occurs ${n} times in ${args.path}; include more surrounding context to make it unique, then retry.`,
      );
    }
    const expected = text.replace(args.oldString, args.newString);
    fs.writeFileSync(target, expected, "utf8");
    if (fs.readFileSync(target, "utf8") !== expected) throw new Error(`edit_file verification failed for ${args.path}: edited content not found on disk. Re-read the file and retry.`);
    ctx.readFiles?.add(target);
    return `Edited ${args.path} (verified on disk)`;
  },
};

interface ExactEdit {
  oldString: string;
  newString: string;
}

/** Validate every edit against the original text, then apply back-to-front. Throws before returning anything writable. */
function applyExactEdits(text: string, edits: ExactEdit[], filePath: string): string {
  const located = edits.map((edit, i) => {
    const label = `edit ${i + 1}`;
    if (edit.oldString === edit.newString) {
      throw new Error(`multi_edit_file: ${label} is a no-op (oldString and newString are identical)`);
    }
    const n = countOccurrences(text, edit.oldString);
    if (n === 0) {
      throw new Error(
        `multi_edit_file: ${label} oldString not found in ${filePath}. Copy it verbatim from a recent read_file (watch whitespace/indentation), or re-read and retry.`,
      );
    }
    if (n > 1) {
      throw new Error(
        `multi_edit_file: ${label} oldString occurs ${n} times in ${filePath}; include more surrounding context to make it unique, then retry.`,
      );
    }
    const start = text.indexOf(edit.oldString);
    return { ...edit, start, end: start + edit.oldString.length, index: i + 1 };
  });
  const byStart = [...located].sort((a, b) => a.start - b.start);
  for (let i = 1; i < byStart.length; i++) {
    if (byStart[i].start < byStart[i - 1].end) {
      throw new Error(
        `multi_edit_file: edits ${byStart[i - 1].index} and ${byStart[i].index} overlap in ${filePath}; merge them into one edit or make their ranges disjoint.`,
      );
    }
  }
  let out = text;
  for (const edit of [...located].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.newString + out.slice(edit.end);
  }
  return out;
}

const multiEditSchema = z.object({
  path: z.string().min(1),
  edits: z
    .array(z.object({ oldString: z.string().min(1), newString: z.string() }))
    .min(1)
    .max(MULTI_EDIT_MAX_EDITS),
});

export const multiEditFile: ToolSpec = {
  name: "multi_edit_file",
  description: `Apply several exact-string replacements to one file atomically (1-${MULTI_EDIT_MAX_EDITS} edits). Every oldString must occur exactly once and edits must not overlap; if any edit fails validation, nothing is written. Prefer this over repeated edit_file calls when changing multiple hunks in one file; copy each oldString verbatim from a recent read_file. Requires permission.`,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string" },
      edits: {
        type: "array",
        items: {
          type: "object",
          properties: { oldString: { type: "string" }, newString: { type: "string" } },
          required: ["oldString", "newString"],
        },
      },
    },
    required: ["path", "edits"],
  },
  schema: multiEditSchema,
  requiresPermission: true,
  checkpointPaths: (raw) => [multiEditSchema.parse(raw).path],
  preview(raw, ctx: ToolContext) {
    const args = multiEditSchema.parse(raw);
    const target = resolveWithin(ctx.cwd, args.path);
    const text = fs.readFileSync(target, "utf8");
    try {
      return createUnifiedDiff(text, applyExactEdits(text, args.edits, args.path), args.path) || undefined;
    } catch {
      return undefined;
    }
  },
  async execute(raw, ctx: ToolContext) {
    const args = multiEditSchema.parse(raw);
    const target = resolveWithin(ctx.cwd, args.path);
    if (ctx.readFiles && !ctx.readFiles.has(target)) {
      throw new Error(
        `multi_edit_file requires reading ${args.path} first in this session; call read_file on it, then retry.`,
      );
    }
    const text = fs.readFileSync(target, "utf8");
    const updated = applyExactEdits(text, args.edits, args.path);
    if (updated === text) throw new Error(`multi_edit_file: edits are a no-op for ${args.path}; nothing changed.`);
    fs.writeFileSync(target, updated, "utf8");
    if (fs.readFileSync(target, "utf8") !== updated) throw new Error(`multi_edit_file verification failed for ${args.path}: edited content not found on disk. Re-read the file and retry.`);
    ctx.readFiles?.add(target);
    return `Edited ${args.path} (${args.edits.length} edits, verified on disk)`;
  },
};
