import { useState } from "react";
import { Box, Text, useInput } from "ink";
import { useTheme } from "./theme.js";
import type { Theme } from "./themes.js";

export function filterThemes(themes: Theme[], query: string): Theme[] {
  const q = query.trim().toLowerCase();
  if (!q) return themes;
  return themes.filter(
    (t) => t.name.toLowerCase().includes(q) || t.label.toLowerCase().includes(q),
  );
}

const PAGE_SIZE = 10;

export interface ThemePickerProps {
  themes: Theme[];
  currentThemeName: string;
  onSelect: (theme: Theme) => void;
  onClose: () => void;
  width?: number;
}

export function ThemePicker({ themes, currentThemeName, onSelect, onClose, width = 100 }: ThemePickerProps) {
  const theme = useTheme();
  const col = theme.colors;
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(() => {
    const i = themes.findIndex((t) => t.name === currentThemeName);
    return i === -1 ? 0 : i;
  });

  const filtered = filterThemes(themes, query);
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
  const pageStart = Math.max(0, Math.min(sel - Math.floor(PAGE_SIZE / 2), Math.max(0, filtered.length - PAGE_SIZE)));
  const visible = filtered.slice(pageStart, pageStart + PAGE_SIZE);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={col.accent}
      backgroundColor={col.toolBg}
      paddingX={1}
      width={panelWidth}
      marginTop={1}
    >
      <Box justifyContent="space-between">
        <Text bold color={col.accent}>Select theme</Text>
        <Text color={col.muted}>Esc close · ↑↓ · Enter</Text>
      </Box>
      <Text color={col.text}>
        <Text color={col.accent}>Search: </Text>
        {query}
        <Text color={col.accent}>▌</Text>
      </Text>
      <Box flexDirection="column">
        {filtered.length === 0 && <Text color={col.muted}>No themes match “{query}”</Text>}
        {visible.map((t, j) => {
          const i = pageStart + j;
          const isSel = i === sel;
          return (
            <Box key={t.name} backgroundColor={isSel ? col.selectionBg : undefined} paddingX={1}>
              <Text color={col.text}>
                <Text color={col.accent}>{isSel ? "❯ " : "  "}</Text>
                <Text backgroundColor={t.colors.accent}>{"  "}</Text>
                <Text backgroundColor={t.colors.success}>{"  "}</Text>
                <Text backgroundColor={t.colors.error}>{"  "}</Text>{" "}
                <Text bold={isSel}>{t.name}</Text>{" "}
                {t.name === currentThemeName && <Text color={col.success}>✓ </Text>}
                <Text color={col.muted}>
                  {t.label}
                  {t.description ? ` · ${t.description}` : ""} ({t.source})
                </Text>
              </Text>
            </Box>
          );
        })}
      </Box>
      <Text color={col.muted}>↑↓ navigate · Enter apply theme · type to filter</Text>
    </Box>
  );
}
