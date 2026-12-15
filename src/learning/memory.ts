import fs from "node:fs";
import path from "node:path";
import { MEMORY_INDEX_MAX_LINES, MEMORY_PROMPT_MAX_CHARS } from "../config/constants.js";
import { resolveHarnessHome } from "../config/env.js";
import { parseFrontmatter } from "../subagents/registry.js";

export type LessonType = "user" | "feedback" | "project" | "reference";

export interface MemoryLesson {
  type: LessonType;
  title: string;
  lesson: string;
}

const isUserMemory = (line: string) => / \((user|feedback)\)$/.test(line);

function hashSlug(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, "0");
}

/** Absolute git-root (or cwd when no repo) as a stable directory slug. */
export function projectSlug(cwd: string): string {
  let dir = path.resolve(cwd);
  let projectDir = dir;
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      projectDir = dir;
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const base = path.basename(projectDir) || "root";
  const cleaned = base.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";
  return `${cleaned}-${hashSlug(projectDir)}`;
}

export function projectMemoryDir(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveHarnessHome(env), "projects", projectSlug(cwd), "memory");
}

export function memoryIndexFile(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(projectMemoryDir(cwd, env), "MEMORY.md");
}

export function loadMemoryIndex(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  try {
    return fs.readFileSync(memoryIndexFile(cwd, env), "utf8");
  } catch {
    return "";
  }
}

/** Keep user preferences and corrections ahead of project notes in the prompt. */
export function memoryIndexForPrompt(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  maxChars = MEMORY_PROMPT_MAX_CHARS,
): string {
  const raw = loadMemoryIndex(cwd, env).trim();
  if (!raw) return "";
  const lines = raw.split("\n").filter(Boolean);
  const prioritized = [...lines.filter(isUserMemory), ...lines.filter((line) => !isUserMemory(line))].join("\n");
  if (prioritized.length <= maxChars) return prioritized;
  const marker = "\n…[index truncated]";
  const excerpt = prioritized.slice(0, Math.max(0, maxChars - marker.length));
  const lastLine = excerpt.lastIndexOf("\n");
  return (lastLine > 0 ? excerpt.slice(0, lastLine) : excerpt.trimEnd()) + marker.slice(0, maxChars);
}

function topicSlug(title: string, type: LessonType): string {
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || type;
  return slug;
}

/** Save lessons as topic files + newest-first MEMORY.md index lines. Returns count added. */
export function saveLessons(
  lessons: MemoryLesson[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (!lessons.length) return 0;
  const dir = projectMemoryDir(cwd, env);
  const indexFile = memoryIndexFile(cwd, env);
  fs.mkdirSync(dir, { recursive: true });

  const existingIndex = loadMemoryIndex(cwd, env);
  const existingLines = existingIndex.split("\n").filter(Boolean);
  const lessonKey = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");
  const existingKeys = new Set(existingLines.map((line) => {
    const storedLesson = /\]\([^)]*\.md\) — (.*) \((user|feedback|project|reference)\)$/.exec(line)?.[1];
    return lessonKey(storedLesson ?? line.replace(/^[-*]\s*/, ""));
  }));

  const newLines: string[] = [];
  let added = 0;
  for (const lesson of lessons) {
    const lessonText = lesson.lesson.trim();
    const title = lesson.title.trim() || lesson.type;
    if (!lessonText) continue;
    const key = lessonKey(lessonText);
    if (existingKeys.has(key)) continue;

    let file = `${topicSlug(title, lesson.type)}.md`;
    let n = 2;
    while (fs.existsSync(path.join(dir, file))) file = `${topicSlug(title, lesson.type)}-${n++}.md`;

    const topic = [
      "---",
      `name: ${title}`,
      `description: ${lessonText.slice(0, 200)}`,
      `type: ${lesson.type}`,
      `modified: ${new Date().toISOString()}`,
      "---",
      "",
      lessonText,
      "",
    ].join("\n");
    fs.writeFileSync(path.join(dir, file), topic, "utf8");

    newLines.push(`- [${title}](${file}) — ${lessonText} (${lesson.type})`);
    existingKeys.add(key);
    added++;
  }
  if (!added) return 0;

  const merged = [...newLines, ...existingLines].slice(0, MEMORY_INDEX_MAX_LINES);
  fs.writeFileSync(indexFile, `${merged.join("\n")}\n`, "utf8");
  return added;
}

/** Parse reflection-model output lines: `TYPE | title | lesson` (or NONE). */
export function parseReflectionOutput(raw: string): MemoryLesson[] {
  const lessons: MemoryLesson[] = [];
  for (const line of raw.split("\n")) {
    const t = line.trim().replace(/^[-*•]\s*/, "");
    if (!t || /^none\.?$/i.test(t)) continue;
    const parts = t.split("|").map((p) => p.trim());
    if (parts.length !== 3) continue;
    const [typeRaw, titleRaw, lessonRaw] = parts;
    const type = typeRaw.toLowerCase() as LessonType;
    if (!["user", "feedback", "project", "reference"].includes(type)) continue;
    const title = titleRaw.replace(/^["']|["']$/g, "").slice(0, 80);
    const lesson = lessonRaw.replace(/^["']|["']$/g, "").slice(0, 300);
    if (!title || !lesson) continue;
    lessons.push({ type, title, lesson });
    if (lessons.length >= 3) break;
  }
  return lessons;
}

export interface MemoryTopicInfo {
  file: string;
  title: string;
  type: string;
  description: string;
}

export function listMemoryTopics(cwd: string, env: NodeJS.ProcessEnv = process.env): MemoryTopicInfo[] {
  const dir = projectMemoryDir(cwd, env);
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md").sort();
  } catch {
    return [];
  }
  return files.map((file) => {
    try {
      const { fields } = parseFrontmatter(fs.readFileSync(path.join(dir, file), "utf8"));
      return {
        file,
        title: fields.name || file.replace(/\.md$/, ""),
        type: fields.type || "project",
        description: fields.description || "",
      };
    } catch {
      return { file, title: file.replace(/\.md$/, ""), type: "project", description: "" };
    }
  });
}

/** Remove index lines (and their topic files) containing `query`. Returns count removed. */
export function forgetMemory(query: string, cwd: string, env: NodeJS.ProcessEnv = process.env): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const dir = projectMemoryDir(cwd, env);
  const indexFile = memoryIndexFile(cwd, env);
  const lines = loadMemoryIndex(cwd, env).split("\n").filter(Boolean);
  const removed = lines.filter((l) => l.toLowerCase().includes(q));
  if (!removed.length) return 0;
  for (const line of removed) {
    const m = /\(([^)]+\.md)\)/.exec(line);
    if (m) {
      try {
        fs.unlinkSync(path.join(dir, path.basename(m[1])));
      } catch {
        // topic file may already be gone
      }
    }
  }
  const kept = lines.filter((l) => !l.toLowerCase().includes(q));
  fs.writeFileSync(indexFile, kept.length ? `${kept.join("\n")}\n` : "", "utf8");
  return removed.length;
}

/** Delete all memory files for this project. Returns count of files deleted. */
export function clearMemory(cwd: string, env: NodeJS.ProcessEnv = process.env): number {
  const dir = projectMemoryDir(cwd, env);
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  } catch {
    return 0;
  }
  let count = 0;
  for (const f of files) {
    try {
      fs.unlinkSync(path.join(dir, f));
      count++;
    } catch {
      // skip
    }
  }
  return count;
}
