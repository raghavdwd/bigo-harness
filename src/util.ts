import { execFileSync, type ChildProcess } from "node:child_process";
import path from "node:path";
import { MAX_TOOL_OUTPUT_CHARS } from "./config/constants.js";

/** Display form of a relative path: forward slashes on every platform (no-op on POSIX). */
export function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

/** Kill a child and its whole process tree; plain kill() leaves grandchildren alive on Windows. */
export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): void {
  if (process.platform === "win32" && child.pid) {
    try {
      execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      return;
    } catch {
      // fall through to kill()
    }
  }
  try {
    child.kill(signal);
  } catch {
    // already gone
  }
}

export const MAX_OUTPUT_CHARS = MAX_TOOL_OUTPUT_CHARS;

export function truncate(text: string, max = MAX_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n...[truncated ${text.length - max} chars — narrow the query or page with offset/limit instead of re-reading everything]`;
}

export function excerpt(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n…[excerpt shortened]\n";
  if (maxChars <= marker.length) return text.slice(0, maxChars);
  const available = maxChars - marker.length;
  const head = Math.ceil(available / 2);
  return text.slice(0, head) + marker + text.slice(text.length - (available - head));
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
