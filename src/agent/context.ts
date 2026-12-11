import { MODEL_TOOL_RESULT_CHARS } from "../config/constants.js";
import type { Message } from "./types.js";

export function limitToolResultForContext(message: Message): Message {
  const { content } = message;
  if (message.role !== "tool" || typeof content !== "string" || content.length <= MODEL_TOOL_RESULT_CHARS) return message;

  const notice = "\n…[tool output shortened for context; request a narrower range or inspect the transcript]\n";
  const available = MODEL_TOOL_RESULT_CHARS - notice.length;
  const tail = Math.floor(available / 4);
  return { ...message, content: content.slice(0, available - tail) + notice + content.slice(-tail) };
}
