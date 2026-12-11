export const SUGGESTION_SYSTEM_PROMPT = [
  "You suggest the user's next message to a coding agent.",
  "Output ONLY the likely next user message: one short line (at most 12 words), no quotes, no explanation.",
  "Base it on the last assistant response: a natural follow-up such as asking to run the tests, fix an issue, explain something, or continue.",
  "If there is no obvious follow-up, output nothing.",
].join("\n");

/** Normalize a raw suggestion response to a single-line ghost prompt, or null. */
export function cleanSuggestion(raw: string): string | null {
  const line = raw
    .split("\n")
    .map((s) => s.trim().replace(/^[-*•]\s*/, ""))
    .find(Boolean);
  if (!line) return null;
  const cleaned = line.replace(/^["'`]+/, "").replace(/["'`]+$/, "").trim();
  if (!cleaned) return null;
  return cleaned.length > 140 ? `${cleaned.slice(0, 139)}…` : cleaned;
}
