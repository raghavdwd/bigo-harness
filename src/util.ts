import { MAX_TOOL_OUTPUT_CHARS } from "./config/constants.js";

export const MAX_OUTPUT_CHARS = MAX_TOOL_OUTPUT_CHARS;

export function truncate(text: string, max = MAX_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n...[truncated ${text.length - max} chars — narrow the query or page with offset/limit instead of re-reading everything]`;
}

export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    count++;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return count;
}
