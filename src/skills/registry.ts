import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readEnv, resolveHarnessHome } from "../config/env.js";
import { parseFrontmatter } from "../subagents/registry.js";
import { resolveWithin } from "../tools/paths.js";
import { toPosixPath, truncate } from "../util.js";

export interface SkillDef {
  /** Directory name (canonical id). */
  name: string;
  description: string;
  dir: string;
  file: string;
  source: "global" | "project";
  disableModelInvocation: boolean;
  userInvocable: boolean;
  allowedTools: string[];
}

export interface LoadedSkill {
  def: SkillDef;
  body: string;
  resources: string[];
}

const MAX_SKILL_BODY_CHARS = 32_000;
const MAX_RESOURCE_CHARS = 20_000;
const MAX_RESOURCE_LIST = 100;

const TOOL_ALIASES: Record<string, string> = {
  read: "read_file",
  glob: "glob",
  grep: "grep",
  bash: "bash",
  write: "write_file",
  edit: "edit_file",
  websearch: "web_search",
  webfetch: "web_fetch",
  skill: "skill",
  agent: "delegate",
  task: "delegate",
  askuserquestion: "ask_question",
};

/** Parse an `allowed-tools` frontmatter value (space/comma separated, optional `(pattern)` suffixes). */
export function parseAllowedTools(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(/[\s,]+/)
    .map((t) => t.replace(/\(.*\)$/, "").trim().toLowerCase())
    .filter(Boolean)
    .map((t) => TOOL_ALIASES[t] ?? t);
}

function parseSkillDir(dir: string, source: "global" | "project"): SkillDef | undefined {
  const file = path.join(dir, "SKILL.md");
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const { fields } = parseFrontmatter(content);
  const description = fields.description?.trim();
  if (!description) return undefined;
  const name = path.basename(dir);
  return {
    name,
    description: description.slice(0, 1024),
    dir: fs.realpathSync(dir),
    file: fs.realpathSync(file),
    source,
    disableModelInvocation: /^(true|yes|1)$/i.test(fields["disable-model-invocation"] ?? ""),
    userInvocable: !/^(false|no|0)$/i.test(fields["user-invocable"] ?? ""),
    allowedTools: parseAllowedTools(fields["allowed-tools"] ?? fields.allowedTools),
  };
}

function skillsIn(dir: string, source: "global" | "project"): SkillDef[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: SkillDef[] = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const def = parseSkillDir(path.join(dir, e.name), source);
    if (def) out.push(def);
  }
  return out;
}

function ancestorDirs(cwd: string, homeDir: string): string[] {
  const dirs: string[] = [];
  let dir = path.resolve(cwd);
  for (;;) {
    dirs.push(dir);
    if (fs.existsSync(path.join(dir, ".git"))) break;
    if (path.resolve(dir) === path.resolve(homeDir)) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dirs.reverse();
}

/**
 * Discover skills, lowest → highest precedence:
 * global (~/.agents, ~/.claude, ~/.bigo) then project ancestors
 * (git root → cwd; per level .agents, .claude, .bigo). Later wins by name.
 */
export function loadSkills(cwd: string, env: NodeJS.ProcessEnv = process.env): SkillDef[] {
  const cfg = readEnv(env);
  const homeDir = cfg.home ?? os.homedir();
  const byName = new Map<string, SkillDef>();

  const globalRoots = [
    path.join(homeDir, ".agents", "skills"),
    path.join(homeDir, ".claude", "skills"),
    path.join(resolveHarnessHome(env), "skills"),
  ];
  for (const root of globalRoots) {
    for (const def of skillsIn(root, "global")) byName.set(def.name, def);
  }

  for (const ancestor of ancestorDirs(cwd, homeDir)) {
    for (const root of [
      path.join(ancestor, ".agents", "skills"),
      path.join(ancestor, ".claude", "skills"),
      path.join(ancestor, ".bigo", "skills"),
    ]) {
      for (const def of skillsIn(root, "project")) byName.set(def.name, def);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function listResources(dir: string): string[] {
  const out: string[] = [];
  const visit = (d: string, depth: number): void => {
    if (depth > 3 || out.length >= MAX_RESOURCE_LIST) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) visit(full, depth + 1);
      else if (e.isFile() && full !== path.join(dir, "SKILL.md")) {
        out.push(toPosixPath(path.relative(dir, full)));
      }
    }
  };
  visit(dir, 0);
  return out;
}

/** Load a skill's SKILL.md body plus a listing of its bundled resources. */
export function loadSkill(def: SkillDef): LoadedSkill {
  const { body } = parseFrontmatter(fs.readFileSync(def.file, "utf8"));
  return {
    def,
    body: truncate(body, MAX_SKILL_BODY_CHARS),
    resources: listResources(def.dir),
  };
}

/** Load one bundled resource by skill-relative path (validated inside the skill dir). */
export function loadSkillResource(def: SkillDef, relativePath: string): string {
  if (path.isAbsolute(relativePath)) {
    throw new Error(`Skill resource path must be relative: ${relativePath}`);
  }
  const target = resolveWithin(def.dir, relativePath);
  const raw = fs.readFileSync(target, "utf8");
  if (raw.includes("\0")) throw new Error(`Skill resource is binary, cannot load as text: ${relativePath}`);
  return truncate(raw, MAX_RESOURCE_CHARS);
}

/** Build the task text for a user-invoked `/<skill>` command (skill preloaded inline). */
export function buildSkillInvocationTask(
  def: SkillDef,
  requestText: string,
): string {
  return [
    `Use the "${def.name}" skill to complete the user's request. Its content is loaded below; follow it unless it conflicts with the user's request or system rules.`,
    "",
    formatLoadedSkill(loadSkill(def)),
    "",
    `User request: ${requestText.trim() || def.name}`,
  ].join("\n");
}

/** The canonical text returned when a skill is activated (tool result / user invocation). */
export function formatLoadedSkill(loaded: LoadedSkill): string {
  const { def, body, resources } = loaded;
  const parts = [
    `<skill name="${def.name}" location="${def.dir}">`,
    body,
  ];
  if (def.allowedTools.length) {
    parts.push("", `Declared allowed-tools: ${def.allowedTools.join(", ")} (advisory; permission mode still applies).`);
  }
  if (resources.length) {
    parts.push(
      "",
      "Bundled resources (load with the skill tool's `path` argument, relative to the skill directory):",
      ...resources.map((r) => `- ${r}`),
    );
  }
  parts.push("</skill>");
  return parts.join("\n");
}
