import { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { SkillDef } from "../skills/registry.js";
import { useTheme } from "./theme.js";
import { wrapText } from "./QuestionPrompt.js";
import { windowRange } from "./state.js";

export function filterSkills(skills: SkillDef[], query: string): SkillDef[] {
  const q = query.trim().toLowerCase();
  if (!q) return skills;
  return skills.filter(
    (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
  );
}

const PAGE_SIZE = 8;

export interface SkillsPickerProps {
  skills: SkillDef[];
  onSelect: (skill: SkillDef) => void;
  onClose: () => void;
  width?: number;
}

export function SkillsPicker({ skills, onSelect, onClose, width = 100 }: SkillsPickerProps) {
  const theme = useTheme();
  const col = theme.colors;
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);

  const filtered = filterSkills(skills, query);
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
      if (selected?.userInvocable) onSelect(selected);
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
        <Text bold color={col.accent}>Skills</Text>
        <Text color={col.muted}>Esc close · ↑↓ · Enter run</Text>
      </Box>
      <Text color={col.text}>
        <Text color={col.accent}>Search: </Text>
        {query}
        <Text color={col.accent}>▌</Text>
      </Text>
      <Box flexDirection="column">
        {skills.length === 0 && (
          <Text color={col.muted}>No skills found — add one under ~/.bigo/skills/&lt;name&gt;/SKILL.md</Text>
        )}
        {skills.length > 0 && filtered.length === 0 && (
          <Text color={col.muted}>No skills match “{query}”</Text>
        )}
        {filtered.slice(start, end).map((s, j) => {
          const i = start + j;
          const isSel = i === sel;
          const selectable = s.userInvocable;
          const descLines = wrapText(s.description, panelWidth - 8, 2);
          return (
            <Box key={s.name} flexDirection="column" backgroundColor={isSel ? col.selectionBg : undefined} paddingX={1}>
              <Text color={selectable ? col.text : col.muted}>
                <Text color={col.accent}>{isSel ? "❯ " : "  "}</Text>
                <Text bold={isSel}>{s.name}</Text>{" "}
                <Text color={col.muted}>
                  ({s.source}
                  {s.disableModelInvocation ? ", user-only" : ""}
                  {s.userInvocable ? "" : ", model-only"})
                </Text>
              </Text>
              {descLines.map((l, li) => (
                <Text key={li} color={col.muted}>
                  {"    "}
                  {l}
                </Text>
              ))}
            </Box>
          );
        })}
      </Box>
      <Text color={col.muted}>↑↓ navigate · Enter run skill · type to filter</Text>
    </Box>
  );
}
