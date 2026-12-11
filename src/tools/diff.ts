import { MAX_DIFF_CELLS } from "../config/constants.js";

type Op = { kind: " " | "-" | "+"; line: string; oldNo: number; newNo: number };

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function diffOps(oldLines: string[], newLines: string[]): Op[] {
  const ops: Op[] = [];
  let oldNo = 1;
  let newNo = 1;
  const push = (kind: Op["kind"], line: string) => {
    ops.push({ kind, line, oldNo, newNo });
    if (kind !== "+") oldNo++;
    if (kind !== "-") newNo++;
  };

  // LCS via DP; fall back to delete-all/insert-all for very large inputs.
  if (oldLines.length * newLines.length > MAX_DIFF_CELLS) {
    oldLines.forEach((l) => push("-", l));
    newLines.forEach((l) => push("+", l));
    return ops;
  }

  const m = oldLines.length;
  const n = newLines.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = oldLines[i] === newLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      push(" ", oldLines[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      push("-", oldLines[i]);
      i++;
    } else {
      push("+", newLines[j]);
      j++;
    }
  }
  while (i < m) push("-", oldLines[i++]);
  while (j < n) push("+", newLines[j++]);
  return ops;
}

/** Unified diff (3 lines of context) between oldText and newText. Returns "" when identical. */
export function createUnifiedDiff(oldText: string, newText: string, label: string): string {
  if (oldText === newText) return "";
  const ops = diffOps(splitLines(oldText), splitLines(newText));
  const changeIdx = ops.map((o, i) => (o.kind !== " " ? i : -1)).filter((i) => i >= 0);
  if (!changeIdx.length) return "";

  const context = 3;
  const hunks: { start: number; end: number }[] = [];
  for (const idx of changeIdx) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length, idx + context + 1);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else hunks.push({ start, end });
  }

  const out = [`--- a/${label}`, `+++ b/${label}`];
  for (const h of hunks) {
    const slice = ops.slice(h.start, h.end);
    const oldCount = slice.filter((o) => o.kind !== "+").length;
    const newCount = slice.filter((o) => o.kind !== "-").length;
    out.push(`@@ -${slice[0].oldNo},${oldCount} +${slice[0].newNo},${newCount} @@`);
    for (const o of slice) out.push(`${o.kind}${o.line}`);
  }
  return out.join("\n");
}
