import {
  AUTO_COMPACT_PROMPT_FRACTION,
  CHARS_PER_TOKEN_ESTIMATE,
  SUMMARY_KEEP_RECENT_CHARS,
  SUMMARY_MAX_CHARS,
} from "../config/constants.js";
import type { Message, Provider, Usage } from "./types.js";
import type { SessionStore } from "../session.js";

export const SUMMARY_MARKER = "…[conversation summary]";

export function messageChars(m: Message): number {
  let n = typeof m.content === "string" ? m.content.length : 0;
  for (const tc of m.tool_calls ?? []) n += tc.function.arguments.length;
  return n;
}

export function totalChars(messages: readonly Message[]): number {
  return messages.reduce((n, m) => n + messageChars(m), 0);
}

export function estimatePromptTokens(messages: readonly Message[]): number {
  return Math.ceil(totalChars(messages) / CHARS_PER_TOKEN_ESTIMATE);
}

/** First index whose suffix (to end of array) fits within `budgetChars`; earlier messages get summarized. */
export function compactionBoundary(messages: readonly Message[], budgetChars = SUMMARY_KEEP_RECENT_CHARS): number {
  let total = 0;
  let boundary = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    total += messageChars(messages[i]);
    if (total > budgetChars) {
      boundary = i + 1;
      break;
    }
  }
  while (boundary > 0 && messages[boundary]?.role === "tool") boundary--;
  return boundary;
}

export function buildSummaryPromptInstruction(): string {
  return [
    "Summarize the conversation above so work can continue seamlessly after this summary replaces it.",
    "Preserve, in order:",
    "1. The user's overall goal and any constraints or preferences stated.",
    "2. Key decisions made and why.",
    "3. Files read or changed (paths, what changed, current state).",
    "4. Commands run and their important results (tests, errors, fixes tried).",
    "5. Current state of work and the exact next steps.",
    "6. Any open questions, blockers, or todos.",
    "Be concrete (file paths, identifiers, error messages). Do not pad. Output only the summary, no preamble.",
  ].join("\n");
}

export interface CompactSessionResult {
  savedChars: number;
  summarized: boolean;
  usage?: Usage;
}

/** Compact a session's persisted context in place (shared by TUI/REPL `/compact`). Returns null when nothing to compact. */
export async function compactSession(
  session: SessionStore,
  opts: { provider: Provider; model: string; signal?: AbortSignal; keepRecentChars?: number },
): Promise<CompactSessionResult | null> {
  const messages = session.loadContextMessages();
  const boundary = compactionBoundary(messages, opts.keepRecentChars ?? SUMMARY_KEEP_RECENT_CHARS);
  if (boundary <= 0) return null;
  const span = messages.slice(0, boundary);
  const tail = messages.slice(boundary);
  const beforeChars = totalChars(messages);
  let summary = "";
  let usage: Usage | undefined;
  try {
    const res = await opts.provider.stream(
      opts.model,
      [
        { role: "system", content: "You summarize coding-agent conversations concisely and faithfully." },
        ...span.map((m) => ({ ...m })),
        { role: "user", content: buildSummaryPromptInstruction() },
      ],
      [],
      () => {},
      opts.signal,
    );
    usage = res.usage;
    summary = res.content.trim();
  } catch {
    summary = "";
  }
  const summarized = Boolean(usage);
  if (!summary) {
    const lines: string[] = [];
    for (const m of span) {
      if (typeof m.content !== "string" || !m.content) continue;
      const head = m.content.split("\n")[0].slice(0, 240);
      if (m.role === "user") lines.push(`- User: ${head}`);
      else if (m.role === "assistant") lines.push(`- Assistant: ${head}`);
      else if (m.role === "tool") lines.push(`- Tool result (${m.name ?? "tool"}): ${head}`);
    }
    summary = lines.join("\n").slice(0, SUMMARY_MAX_CHARS);
  }
  const summaryMessage = makeSummaryMessage(summary);
  session.appendCompaction(boundary, summaryMessage, tail);
  if (usage) session.appendUsage(usage);
  return { savedChars: Math.max(0, beforeChars - totalChars([summaryMessage, ...tail])), summarized, usage };
}

export function makeSummaryMessage(summary: string): Message {
  const trimmed = summary.trim();
  const body = trimmed.length > SUMMARY_MAX_CHARS ? `${trimmed.slice(0, SUMMARY_MAX_CHARS)}\n…[summary truncated]` : trimmed;
  return {
    role: "user",
    content: `${SUMMARY_MARKER} Earlier conversation was compacted to save context. Continue from this summary; the full transcript remains in the session file.\n\n${body}`,
  };
}
