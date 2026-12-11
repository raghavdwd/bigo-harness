import fs from "node:fs";
import path from "node:path";
import { CONTEXT_SNIPPET_CHARS, CONTEXT_TREE_DEPTH, CONTEXT_TREE_LIMIT } from "./config/constants.js";
import { walkFiles } from "./tools/paths.js";

function readSnippet(cwd: string, name: string, max = CONTEXT_SNIPPET_CHARS): string | undefined {
  const p = path.join(cwd, name);
  if (!fs.existsSync(p)) return undefined;
  try {
    return fs.readFileSync(p, "utf8").slice(0, max);
  } catch {
    return undefined;
  }
}

export function buildSystemPrompt(cwd: string): string {
  const tree = walkFiles(cwd, CONTEXT_TREE_DEPTH).slice(0, CONTEXT_TREE_LIMIT);
  const parts = [
    "You are BigO Harness, a coding agent running in a terminal. You help by reading and changing code in the working directory using tools.",
    "",
    "Rules:",
    "- Use tools to inspect the project before editing; do not guess file contents.",
    "- Prefer edit_file for small changes, write_file for new files. Make minimal, focused changes.",
    "- After changing code, verify with bash (run the project's tests/build when available) and report what you ran.",
    "- If a tool call is denied or fails, read the error and adapt; do not retry the identical failing call.",
    "- Never claim success for something you did not actually do or verify.",
    "",
    `Working directory: ${cwd}`,
    "",
    "Project files (top levels):",
    tree.join("\n") || "(empty)",
  ];

  const agents = readSnippet(cwd, "AGENTS.md");
  if (agents) parts.push("", "AGENTS.md:", agents);
  const readme = readSnippet(cwd, "README.md");
  if (readme) parts.push("", "README.md (excerpt):", readme);

  return parts.join("\n");
}
