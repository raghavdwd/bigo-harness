export type ThinkingLevel = "off" | "low" | "medium" | "high";

export const THINKING_LEVELS: ThinkingLevel[] = ["off", "low", "medium", "high"];

/** How a provider accepts a thinking/effort level in its chat-completions body. */
export type ReasoningStyle = "openrouter" | "effort" | "none";

export function parseThinkingLevel(raw: string | undefined): ThinkingLevel | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  return (THINKING_LEVELS as string[]).includes(v) ? (v as ThinkingLevel) : undefined;
}

/** Next level in the Ctrl+T cycle: off → low → medium → high → off. */
export function nextThinkingLevel(level: ThinkingLevel): ThinkingLevel {
  return THINKING_LEVELS[(THINKING_LEVELS.indexOf(level) + 1) % THINKING_LEVELS.length];
}
