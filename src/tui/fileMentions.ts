interface FileMention {
  start: number;
  end: number;
  path: string;
  range: string;
  complete: boolean;
}

export function parseFileMentions(text: string): FileMention[] {
  if (!text.includes("\n") && text.trimStart().startsWith("/")) return [];
  const mentions: FileMention[] = [];
  for (const match of text.matchAll(/(?<!\S)@(?:"((?:[^"\\\r\n]|\\[^\r\n])*)("?)|([^\s":@]*))(:[\d-]*)?/g)) {
    const [token, quoted, closingQuote, bare, range = ""] = match;
    const start = match.index;
    const end = start + token.length;
    if (end < text.length && !/\s/.test(text[end])) continue;
    let path = bare ?? quoted;
    if (closingQuote) {
      try {
        path = JSON.parse(`"${quoted}"`) as string;
      } catch {
        continue;
      }
    }
    const bounds = /^:([1-9]\d*)(?:-([1-9]\d*))?$/.exec(range);
    const validRange = !range || (
      bounds !== null && Number.isSafeInteger(Number(bounds[1])) &&
      (!bounds[2] || (Number.isSafeInteger(Number(bounds[2])) && Number(bounds[2]) >= Number(bounds[1])))
    );
    mentions.push({ start, end, path, range, complete: Boolean(path && (bare !== undefined || closingQuote) && validRange) });
  }
  return mentions;
}

export function formatFileMention(path: string, range = ""): string {
  return `@${/[\s":@\\]/.test(path) ? JSON.stringify(path) : path}${range}`;
}

export function matchMentionFiles(files: readonly string[], query: string): string[] {
  const needle = query.toLowerCase();
  const nameMatches: string[] = [];
  const pathMatches: string[] = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    if (!lower.includes(needle)) continue;
    if (lower.slice(lower.lastIndexOf("/") + 1).startsWith(needle)) nameMatches.push(file);
    else pathMatches.push(file);
  }
  return [...nameMatches, ...pathMatches];
}
