import { MODEL_TOOL_RESULT_CHARS } from "../config/constants.js";
import type { Message } from "./types.js";

// Providers reject a tool result with no matching preceding assistant tool call, so drop orphans (e.g. left by a compaction tail that split a call group).
export function repairOrphanedToolMessages<T extends Message>(messages: readonly T[]): T[] {
  const valid = new Set<string>();
  const repaired: T[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      valid.clear();
      for (const call of message.tool_calls ?? []) valid.add(call.id);
      repaired.push(message);
    } else if (message.role === "tool") {
      if (message.tool_call_id && valid.has(message.tool_call_id)) {
        valid.delete(message.tool_call_id);
        repaired.push(message);
      }
    } else {
      valid.clear();
      repaired.push(message);
    }
  }
  return repaired;
}

export function limitToolResultForContext(message: Message): Message {
  const { content } = message;
  if (message.role !== "tool" || typeof content !== "string" || content.length <= MODEL_TOOL_RESULT_CHARS) return message;

  const notice = "\n…[tool output shortened for context; request a narrower range or inspect the transcript]\n";
  const available = MODEL_TOOL_RESULT_CHARS - notice.length;
  const tail = Math.floor(available / 4);
  return { ...message, content: content.slice(0, available - tail) + notice + content.slice(-tail) };
}
