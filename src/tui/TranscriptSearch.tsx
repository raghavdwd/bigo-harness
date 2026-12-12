import { stripVTControlCharacters } from "node:util";
import { useMemo, useRef, useState } from "react";
import { Box, Text, useInput, usePaste } from "ink";
import { CursorGlyph } from "./InputBox.js";
import { ICONS } from "./icons.js";
import { imageAttachmentLabel, type Entry } from "./state.js";
import { useTheme } from "./theme.js";

export interface TranscriptMatch {
  entryId: number;
  label: string;
  line: string;
  start: number;
  end: number;
  indexInEntry: number;
}

function searchableText(entry: Entry): [label: string, text: string] {
  switch (entry.kind) {
    case "work":
      return ["", ""];
    case "welcome":
      return ["", ""];
    case "user":
      return ["You", [entry.text, entry.imageCount ? imageAttachmentLabel(entry.imageCount) : ""].join(" ")];
    case "assistant":
      return ["Assistant", entry.text];
    case "system":
      return ["System", entry.text];
    case "tool":
      return [entry.name, [`${entry.name} ${entry.argsSummary}`, entry.preview, entry.result ?? entry.resultPreview].join("\n")];
    case "subagent":
      return [entry.subagentType, [entry.subagentType, entry.taskId, entry.description, entry.activity, entry.result ?? entry.resultPreview].join("\n")];
  }
}

export function findTranscriptMatches(entries: readonly Entry[], query: string): TranscriptMatch[] {
  const term = query.trim();
  if (!term) return [];
  const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const matches: TranscriptMatch[] = [];
  for (const entry of entries) {
    const [label, text] = searchableText(entry);
    let indexInEntry = 0;
    for (const line of text.split("\n")) {
      const match = pattern.exec(line);
      if (!match) continue;
      matches.push({ entryId: entry.id, label, line, start: match.index, end: match.index + match[0].length, indexInEntry });
      indexInEntry++;
    }
  }
  return matches;
}

export function locateTranscriptMatch(frame: string, match: TranscriptMatch): number {
  const fullLine = match.line.trim().toLowerCase();
  const term = match.line.slice(match.start, match.end).toLowerCase();
  const rows = stripVTControlCharacters(frame).toLowerCase().split("\n");
  const matchingRows = rows.flatMap((row, index) => row.includes(term) ? [index] : []);
  const matchingRow = matchingRows[Math.min(match.indexInEntry, matchingRows.length - 1)];
  if (matchingRow !== undefined && rows[matchingRow].includes(fullLine)) return matchingRow;
  return matchingRows.find((row) => rows[row].includes(fullLine)) ?? matchingRow ?? 0;
}

export function MatchExcerpt({ match }: { match: TranscriptMatch }) {
  const { colors } = useTheme();
  const from = Math.max(0, match.start - 15);
  return (
    <Text wrap="truncate-end" color={colors.text}>
      {from > 0 ? "…" : ""}{match.line.slice(from, match.start)}
      <Text bold color={colors.accent}>{match.line.slice(match.start, match.end)}</Text>
      {match.line.slice(match.end, match.end + 100)}
    </Text>
  );
}

export function TranscriptSearch({
  entries,
  active,
  onOpen,
  onClose,
}: {
  entries: Entry[];
  active: Entry[];
  onOpen: (match: TranscriptMatch) => void;
  onClose: () => void;
}) {
  const { colors } = useTheme();
  const [search, setSearch] = useState<{ query: string; selected: number | null }>({ query: "", selected: null });
  const searchRef = useRef(search);
  const { query, selected } = search;
  const matches = useMemo(() => findTranscriptMatches([...entries, ...active], query), [entries, active, query]);
  const index = Math.min(selected ?? matches.length - 1, matches.length - 1);
  const match = matches[index];

  const update = (query: string, selected: number | null = null) => {
    searchRef.current = { query, selected };
    setSearch(searchRef.current);
  };

  const append = (text: string) => update(searchRef.current.query + text.replace(/[\r\n]+/g, " "));

  usePaste(append);
  useInput((input, key) => {
    if (key.eventType === "release") return;
    if (key.escape || (key.ctrl && (input === "c" || input === "f"))) {
      onClose();
    } else if (key.return || key.upArrow || key.downArrow) {
      const current = searchRef.current;
      const hits = current.query === query ? matches : findTranscriptMatches([...entries, ...active], current.query);
      if (!hits.length) return;
      const currentIndex = Math.min(current.selected ?? hits.length - 1, hits.length - 1);
      if (key.return) onOpen(hits[currentIndex]);
      else update(current.query, (currentIndex + (key.upArrow ? -1 : 1) + hits.length) % hits.length);
    } else if (key.backspace || key.delete) {
      update(Array.from(searchRef.current.query).slice(0, -1).join(""));
    } else if (key.ctrl && input === "u") {
      update("");
    } else if (input && !key.ctrl && !key.meta && !key.tab) {
      append(input);
    }
  });

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={colors.accent} paddingX={1}>
      <Text wrap="truncate-end" color={colors.text}>
        <Text bold color={colors.accent}><Text aria-hidden>{ICONS.search} </Text>Find </Text>
        {query}<CursorGlyph char={"\u00A0"} />
      </Text>
      {match ? (
        <>
          <Text color={colors.muted} wrap="truncate-end">{index + 1}/{matches.length} · {match.label} · ↑/↓ matches · Enter opens · Esc closes</Text>
          <MatchExcerpt match={match} />
        </>
      ) : (
        <Text color={colors.muted}>{query.trim() ? "No matches" : "Type to search"} · Esc closes</Text>
      )}
    </Box>
  );
}
