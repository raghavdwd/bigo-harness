import fs from "node:fs";
import path from "node:path";
import { resolveHarnessHome } from "../config/env.js";

export interface SubagentDef {
  id: string;
  description: string;
  tools: string[];
  providerId?: string;
  model?: string;
  maxSteps: number;
  backgroundDefault: boolean;
  systemPrompt: string;
  source: "builtin" | "global" | "project";
}

export const READONLY_TOOL_NAMES = ["read_file", "list_files", "glob", "grep", "diagnostics", "web_search", "web_fetch"] as const;

export const ALL_TOOL_NAMES = [...READONLY_TOOL_NAMES, "write_file", "edit_file", "multi_edit_file", "bash", "skill", "scratchpad"] as const;

const exploreSystem = [
  "You are the `explore` subagent: a fast, read-only codebase and web explorer.",
  "Search and read widely (list_files, glob, grep, read_file, web_search, web_fetch), but never edit files or run shell commands.",
  "Return a concise, evidence-based summary: key files with paths (and line refs where relevant), the facts you verified, and anything you could not determine. Do not invent file contents or line numbers.",
].join("\n");

const generalSystem = [
  "You are the `general` subagent: a capable worker for a bounded, multi-step task delegated by the main agent.",
  "Work autonomously within the task scope, verify your work with tools where possible, and return a concise summary of what you did, what you verified, and what remains uncertain. Never claim success for actions you did not actually complete.",
].join("\n");

export const BUILTIN_SUBAGENTS: SubagentDef[] = [
  {
    id: "explore",
    description:
      "Fast read-only exploration of the codebase and web (search files, read code, web search). Use for research, mapping architecture, and gathering evidence without changing anything — prefer delegating broad, multi-area research here instead of reading everything in the main context.",
    tools: [...READONLY_TOOL_NAMES],
    maxSteps: 12,
    backgroundDefault: true,
    systemPrompt: exploreSystem,
    source: "builtin",
  },
  {
    id: "general",
    description:
      "General-purpose worker for multi-step tasks including edits and shell commands. Use when a bounded piece of implementation or investigation can proceed independently — delegate the slice instead of doing every step in the main context.",
    tools: [...ALL_TOOL_NAMES],
    maxSteps: 25,
    backgroundDefault: false,
    systemPrompt: generalSystem,
    source: "builtin",
  },
];

function foldBlockScalar(blockLines: string[]): string {
  const paragraphs: string[][] = [];
  let current: string[] = [];
  for (const line of blockLines) {
    if (line.trim() === "") {
      if (current.length) paragraphs.push(current);
      current = [];
    } else {
      current.push(line.trim());
    }
  }
  if (current.length) paragraphs.push(current);
  return paragraphs.map((p) => p.join(" ")).join("\n");
}

function literalBlockScalar(blockLines: string[]): string {
  const trimmed = [...blockLines];
  while (trimmed.length && trimmed[0].trim() === "") trimmed.shift();
  while (trimmed.length && trimmed[trimmed.length - 1].trim() === "") trimmed.pop();
  return trimmed.join("\n");
}

export function parseFrontmatter(content: string): { fields: Record<string, string>; body: string } {
  const lines = content.split("\n");
  if (lines[0]?.trim() !== "---") return { fields: {}, body: content.trim() };
  const fields: Record<string, string> = {};
  let i = 1;
  let listKey: string | null = null;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "---") {
      i++;
      break;
    }
    const listItem = /^\s*-\s+(.+)$/.exec(line);
    if (listKey && listItem) {
      fields[listKey] = `${fields[listKey] ?? ""},${listItem[1].trim()}`;
      continue;
    }
    listKey = null;
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, value] = kv;
    const trimmed = value.trim();
    // YAML block scalar: `>` folded / `|` literal, optional chomping or indent indicator (e.g. >-, |+, >2)
    const block = /^([>|])(?:[+-]?\d*|\d*[+-]?)\s*(?:#.*)?$/.exec(trimmed);
    if (block) {
      const blockLines: string[] = [];
      let indent: number | null = null;
      i++;
      for (; i < lines.length; i++) {
        const blockLine = lines[i];
        if (blockLine.trim() === "") {
          if (indent !== null) blockLines.push("");
          continue;
        }
        if (blockLine.trim() === "---") break;
        const lineIndent = blockLine.length - blockLine.trimStart().length;
        if (indent === null) indent = lineIndent;
        if (lineIndent < indent) break;
        blockLines.push(blockLine.slice(indent));
      }
      i--; // outer loop's i++ lands on the first line after the block
      fields[key] = block[1] === ">" ? foldBlockScalar(blockLines) : literalBlockScalar(blockLines);
      continue;
    }
    if (trimmed === "") {
      listKey = key;
      fields[key] = "";
    } else {
      fields[key] = trimmed.replace(/^["']|["']$/g, "");
    }
  }
  return { fields, body: lines.slice(i).join("\n").trim() };
}

function parseTools(raw: string | undefined): string[] | undefined {
  if (!raw?.trim()) return undefined;
  const cleaned = raw.trim().replace(/^\[/, "").replace(/\]$/, "");
  const tools = cleaned
    .split(",")
    .map((t) => t.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
  return tools.length ? tools : undefined;
}

export function parseSubagentFile(
  content: string,
  fallbackId: string,
  source: "global" | "project",
): SubagentDef {
  const { fields, body } = parseFrontmatter(content);
  const id = fields.name?.trim() || fallbackId;
  const maxStepsRaw = Number(fields.maxSteps ?? fields.max_steps);
  return {
    id,
    description:
      fields.description?.trim() ||
      body.split("\n").find((l) => l.trim())?.trim().slice(0, 160) ||
      id,
    tools: parseTools(fields.tools) ?? [...ALL_TOOL_NAMES],
    providerId: fields.provider?.trim() || undefined,
    model: fields.model?.trim() || undefined,
    maxSteps: Number.isFinite(maxStepsRaw) && maxStepsRaw > 0 ? Math.floor(maxStepsRaw) : 25,
    backgroundDefault: /^(true|yes|1)$/i.test(fields.background?.trim() ?? ""),
    systemPrompt: body,
    source,
  };
}

function loadAgentDir(dir: string, source: "global" | "project"): SubagentDef[] {
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  } catch {
    return [];
  }
  const defs: SubagentDef[] = [];
  for (const f of files) {
    try {
      defs.push(parseSubagentFile(fs.readFileSync(path.join(dir, f), "utf8"), path.basename(f, ".md"), source));
    } catch {
      // skip malformed agent files
    }
  }
  return defs;
}

/** Built-ins, overridden by global (~/.bigo/agents), then project (.bigo/agents) definitions. */
export function getSubagentDefs(cwd: string, env: NodeJS.ProcessEnv = process.env): SubagentDef[] {
  const byId = new Map<string, SubagentDef>();
  for (const d of BUILTIN_SUBAGENTS) byId.set(d.id, d);
  for (const d of loadAgentDir(path.join(resolveHarnessHome(env), "agents"), "global")) byId.set(d.id, d);
  for (const d of loadAgentDir(path.join(cwd, ".bigo", "agents"), "project")) byId.set(d.id, d);
  return [...byId.values()];
}
