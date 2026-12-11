import type { EpisodeRecord } from "./episodes.js";
import type { SkillDef } from "../skills/registry.js";

function formatEpisodes(episodes: EpisodeRecord[]): string {
  if (!episodes.length) {
    return "(no completed episodes recorded yet — base the skill on this conversation and on inspecting the project)";
  }
  return episodes
    .slice(-10)
    .map(
      (e) =>
        `- ${e.ts.slice(0, 10)} [${e.outcome}] ${e.taskPreview} (tools: ${e.toolsUsed.join(", ") || "none"}; ${e.promptTokens + e.completionTokens} tok)`,
    )
    .join("\n");
}

/** Task text for `/learn skill`: distill ONE reusable workflow into a project skill. */
export function buildLearnSkillTask(episodes: EpisodeRecord[]): string {
  const successful = episodes.filter((e) => e.outcome === "completed");
  return [
    "Distill one reusable skill from recent work in this project.",
    "",
    "Recent completed episodes (most recent last):",
    formatEpisodes(successful),
    "",
    "Instructions:",
    "- Identify ONE multi-step workflow that was repeated or clearly successful and is likely to recur. If nothing is worth saving as a skill, say so and create nothing.",
    "- Before writing, verify the workflow's concrete details (commands, file paths, conventions) by inspecting the project with your tools. Never invent commands or paths.",
    "- Create exactly one new directory `.bigo/skills/<kebab-slug>/` containing `SKILL.md` (create any referenced `references/` files only if genuinely needed). Do not modify any other file.",
    "- SKILL.md frontmatter: `name` must equal the directory name (lowercase letters, digits, single hyphens), and `description` must say what the skill does AND when to use it (≤1024 chars).",
    "- Body: concise step-by-step instructions with the exact commands discovered, prerequisites, and gotchas. Keep it under ~200 lines; put long detail in references/ files and point to them.",
    "- After writing, read SKILL.md back with read_file to verify, then briefly summarize the skill you created (name, when to use it) or why nothing was worth saving.",
  ].join("\n");
}

/** Task text for `/learn refine <skill>`: revise a project skill from recent evidence. */
export function buildRefineSkillTask(def: SkillDef, episodes: EpisodeRecord[]): string {
  return [
    `Review and refine the existing skill \`${def.name}\` at ${def.file}.`,
    "",
    "Recent episodes for this project (most recent last):",
    formatEpisodes(episodes.filter((e) => e.outcome === "completed" || e.outcome === "error")),
    "",
    "Instructions:",
    `- Read ${def.file} first (read_file), plus any bundled files it references.`,
    "- Compare the skill against what actually happened in these episodes and this conversation: look for steps that failed, were corrected by the user, are now outdated, or are missing a gotcha that cost time/tokens.",
    "- Make only minimal, evidence-backed edits to that SKILL.md (edit_file). Keep frontmatter valid: name stays equal to the directory name, description still accurately says what/when.",
    "- Do not modify any other file. If the skill is already accurate and complete, make no changes and say why.",
    "- Read the final SKILL.md back to verify, then summarize what you changed (or that no change was needed).",
  ].join("\n");
}
