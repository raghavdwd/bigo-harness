import type { Entry } from "./state.js";

type UserEntry = Extract<Entry, { kind: "user" }>;

export interface ConversationTurn {
  prompt: UserEntry;
  entries: Entry[];
}

export function conversationTurns(entries: readonly Entry[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  for (const entry of entries) {
    const internal = entry.kind === "user" && /^(?:<(?:task|bash)_notification>|\[(?:completion gate|truncated|small-model context)\])/.test(entry.text);
    if (entry.kind === "user" && !internal) {
      turns.push({ prompt: entry, entries: [entry] });
    } else if (!internal && entry.kind !== "welcome") {
      turns.at(-1)?.entries.push(entry);
    }
  }
  return turns;
}

export function replyCopyChoices(text: string, label = "Reply as Markdown"): { label: string; text: string }[] {
  if (!text.trim()) return [];
  const blocks = [...text.matchAll(/^```([^`\r\n]*)\r?\n([\s\S]*?)^```[^\S\r\n]*$/gm)];
  return [
    { label, text },
    ...blocks.map(([, language, code], index) => ({
      label: `Code block ${index + 1}${language.trim() ? ` (${language.trim()})` : ""} · ${code.trimStart().split("\n", 1)[0]}`,
      text: code,
    })),
  ];
}

export function entryCopyText(entry: Entry): string | undefined {
  if (entry.kind === "user" || entry.kind === "assistant") return entry.text;
  if (entry.kind === "tool") return entry.command ?? entry.result ?? entry.preview;
  if (entry.kind === "subagent") return entry.result;
}

export function copyChoices(entries: readonly Entry[]): { label: string; text: string }[] {
  const result: { label: string; text: string }[] = [];
  const reply = [...entries].reverse().find((entry) => entry.kind === "assistant" && entry.workId === undefined);
  if (reply?.kind === "assistant" && reply.text.trim()) {
    result.push(...replyCopyChoices(reply.text, "Last reply as Markdown"));
  }
  const commands = new Set<string>();
  for (let i = entries.length - 1; i >= 0 && commands.size < 10; i--) {
    const entry = entries[i];
    if (entry.kind === "tool" && entry.name === "bash" && entry.command) commands.add(entry.command);
  }
  for (const command of commands) result.push({ label: `Command · ${command}`, text: command });
  return result;
}
