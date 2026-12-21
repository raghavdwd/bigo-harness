import { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { SessionInfo } from "../session.js";
import { stripVTControlCharacters } from "node:util";
import { useTheme } from "./theme.js";
import { windowRange } from "./ModelPicker.js";

export function filterSessions(sessions: SessionInfo[], query: string): SessionInfo[] {
  const q = query.trim().toLowerCase();
  if (!q) return sessions;
  return sessions.filter(
    (s) =>
      s.id.toLowerCase().includes(q) ||
      s.projectLabel.toLowerCase().includes(q) ||
      (s.cwd ?? "").toLowerCase().includes(q) ||
      s.draftPreview?.toLowerCase().includes(q) ||
      s.preview.toLowerCase().includes(q),
  );
}

export function formatSessionTime(ts: number, now: number = Date.now()): string {
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const startOfDay = (t: number) => {
    const x = new Date(t);
    x.setHours(0, 0, 0, 0);
    return x.getTime();
  };
  const daysAgo = Math.round((startOfDay(now) - startOfDay(ts)) / 86_400_000);
  if (daysAgo === 0) return time;
  if (daysAgo === 1) return `Yesterday ${time}`;
  if (daysAgo > 1 && daysAgo < 7) {
    return `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
  }
  return d.toISOString().slice(0, 10);
}

const PAGE_SIZE = 8;

export interface SessionPickerProps {
  sessions: SessionInfo[];
  currentSessionId: string;
  onSelect: (info: SessionInfo) => void;
  onClose: () => void;
  width?: number;
}

export function SessionPicker({ sessions, currentSessionId, onSelect, onClose, width = 100 }: SessionPickerProps) {
  const theme = useTheme();
  const col = theme.colors;
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(() => {
    const i = sessions.findIndex((s) => s.id === currentSessionId);
    return i === -1 ? 0 : i;
  });

  const filtered = filterSessions(sessions, query);
  const sel = Math.min(index, Math.max(0, filtered.length - 1));
  const selected = filtered[sel];

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      onClose();
      return;
    }
    if (key.escape) {
      onClose();
      return;
    }
    if (key.upArrow || key.downArrow) {
      if (filtered.length) {
        const delta = key.upArrow ? -1 : 1;
        setIndex((sel + delta + filtered.length) % filtered.length);
      }
      return;
    }
    if (key.return) {
      if (selected) onSelect(selected);
      return;
    }
    if (key.backspace || key.delete) {
      setQuery((q) => q.slice(0, -1));
      setIndex(0);
      return;
    }
    if (input && !key.ctrl && !key.meta) {
      setQuery((q) => q + input.replace(/[\r\n]+/g, " "));
      setIndex(0);
    }
  });

  const panelWidth = Math.max(40, Math.min(width - 2, 92));
  const [start, end] = windowRange(filtered.length, sel, PAGE_SIZE);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={col.accent}

      paddingX={1}
      width={panelWidth}
      marginTop={1}
    >
      <Box justifyContent="space-between">
        <Text bold color={col.accent}>Resume session</Text>
        <Text color={col.muted}>Esc close · ↑↓ · Enter</Text>
      </Box>
      <Text color={col.text}>
        <Text color={col.accent}>Search: </Text>
        {query}
        <Text color={col.accent}>▌</Text>
      </Text>
      <Box flexDirection="column">
        {sessions.length === 0 && <Text color={col.muted}>No saved sessions for this directory yet</Text>}
        {sessions.length > 0 && filtered.length === 0 && (
          <Text color={col.muted}>No sessions match “{query}”</Text>
        )}
        {filtered.slice(start, end).map((s, j) => {
          const i = start + j;
          const isSel = i === sel;
          return (
            <Box key={s.id} flexDirection="column" backgroundColor={isSel ? col.selectionBg : undefined} paddingX={1}>
              <Text color={col.text}>
                <Text color={col.accent}>{isSel ? "❯ " : "  "}</Text>
                <Text color={col.muted}>{formatSessionTime(s.modifiedAt)} · </Text>
                <Text bold={isSel}>{s.projectLabel}</Text>{" "}
                {s.id === currentSessionId && <Text color={col.success}>✓ </Text>}
                <Text color={col.muted}>
                  · {s.messageCount} msg · {s.id.slice(0, 24)}
                </Text>
              </Text>
              <Text color={col.muted}>{"   "}{s.preview}</Text>
              {s.draftPreview && <Text color={col.accent} wrap="truncate-end">   Draft · {stripVTControlCharacters(s.draftPreview)}</Text>}
            </Box>
          );
        })}
      </Box>
      <Text color={col.muted}>↑↓ navigate · Enter continue session · type to filter</Text>
    </Box>
  );
}
