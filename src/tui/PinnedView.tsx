import { stripVTControlCharacters } from "node:util";
import { Box, Text, type DOMElement } from "ink";
import type { Ref } from "react";
import { diffLineStyle } from "./Transcript.js";
import { MouseTarget } from "./MouseTarget.js";
import { useTheme } from "./theme.js";

export type Pin = { kind: "diff" | "text"; title: string; text: string } | { kind: "log"; id: string };

export function PinnedView({ title, lines, diff, width, rows, offset, panelRef, onClose }: {
  title: string;
  lines: string[];
  diff: boolean;
  width: number;
  rows: number;
  offset: number;
  panelRef: Ref<DOMElement>;
  onClose: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Box ref={panelRef} borderStyle="round" borderColor={colors.border} width={width}
      flexDirection="column" flexShrink={0} paddingX={1}>
      <Box justifyContent="space-between">
        <Text color={colors.accent} bold wrap="truncate-end">{stripVTControlCharacters(title)}</Text>
        <MouseTarget onClick={onClose}><Text color={colors.muted}>[hide]</Text></MouseTarget>
      </Box>
      {lines.slice(offset, offset + rows).map((line, i) => {
        const style = diff ? diffLineStyle(line, colors) : { fg: colors.text };
        return (
          <Box key={offset + i} backgroundColor={style.bg}>
            <Text color={style.fg} wrap="truncate-end">{line || " "}</Text>
          </Box>
        );
      })}
      <Text color={colors.muted} wrap="truncate-end">
        {offset + 1}–{Math.min(lines.length, offset + rows)}/{lines.length} · Ctrl+PgUp/PgDn scroll · Ctrl+P hide
      </Text>
    </Box>
  );
}
