import { Box, Static, Text } from "ink";
import { DIFF_PREVIEW_LINES } from "../config/constants.js";
import { BIGO_LOGO_LINES, BIGO_LOGO_SHORT } from "./logo.js";
import { Markdown } from "./markdown.js";
import type { Entry } from "./state.js";
import { useTheme } from "./theme.js";
import type { Theme, ThemeColors } from "./themes.js";

export function diffLineStyle(line: string, colors: ThemeColors): { fg: string; bg?: string } {
  if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("@@")) {
    return { fg: colors.diffHeader, bg: colors.diffHeaderBg };
  }
  if (line.startsWith("+")) return { fg: colors.diffAdd, bg: colors.diffAddBg };
  if (line.startsWith("-")) return { fg: colors.diffRemove, bg: colors.diffRemoveBg };
  return { fg: colors.muted };
}

export function DiffText({ text, maxLines = DIFF_PREVIEW_LINES }: { text: string; maxLines?: number }) {
  const theme = useTheme();
  const colors = theme.colors;
  const lines = text.split("\n");
  const shown = lines.slice(0, maxLines);
  return (
    <Box flexDirection="column">
      {shown.map((line, i) => {
        const s = diffLineStyle(line, colors);
        return (
          <Box key={i} backgroundColor={s.bg} paddingX={1}>
            <Text color={s.fg}>{line || " "}</Text>
          </Box>
        );
      })}
      {lines.length > maxLines && (
        <Text dimColor>… (+{lines.length - maxLines} more lines)</Text>
      )}
    </Box>
  );
}

function ToolCard({
  entry,
  spinner,
  expanded,
}: {
  entry: Extract<Entry, { kind: "tool" }>;
  spinner: string;
  expanded: boolean;
}) {
  const theme = useTheme();
  const c = theme.colors;
  const icon = entry.status === "running" ? spinner : entry.status === "done" ? "✓" : "✗";
  const color = entry.status === "done" ? c.success : entry.status === "error" ? c.error : c.accent;
  return (
    <Box
      flexDirection="column"
      borderLeft
      borderLeftColor={color}
      paddingX={1}
    >
      <Text>
        <Text color={color} bold>{icon}</Text> <Text bold color={c.text}>{entry.name}</Text>{" "}
        <Text color={c.muted}>{entry.argsSummary}</Text>
      </Text>
      {entry.preview && <DiffText text={entry.preview} />}
      {entry.status !== "running" &&
        (entry.result ?? entry.resultPreview) &&
        (expanded ? (
          <Box flexDirection="column" paddingLeft={2}>
            {(entry.result ?? entry.resultPreview ?? "").split("\n").map((line, i) => (
              <Text key={i} color={c.muted}>
                {line || " "}
              </Text>
            ))}
          </Box>
        ) : (
          <Text color={entry.status === "error" ? c.error : c.muted}>
            {"  "}ctrl+o to see full result
          </Text>
        ))}
    </Box>
  );
}

function SubagentCard({
  entry,
  spinner,
  expanded,
}: {
  entry: Extract<Entry, { kind: "subagent" }>;
  spinner: string;
  expanded: boolean;
}) {
  const theme = useTheme();
  const c = theme.colors;
  const icon =
    entry.status === "running" ? spinner : entry.status === "done" ? "✓" : entry.status === "cancelled" ? "⊘" : "✗";
  const color =
    entry.status === "done" ? c.success : entry.status === "running" ? c.accent : c.error;
  const body = entry.result ?? entry.resultPreview;
  return (
    <Box flexDirection="column" borderLeft borderLeftColor={color} paddingX={1}>
      <Text>
        <Text color={color} bold>{icon}</Text>{" "}
        <Text bold color={c.text}>{entry.subagentType}</Text>
        <Text color={c.muted}> subagent · {entry.taskId}</Text>
        {entry.description ? <Text color={c.muted}> — {entry.description}</Text> : null}
      </Text>
      {entry.status === "running" && (
        <Text color={c.muted}>{"  "}{entry.activity ? `↳ ${entry.activity}` : "running…"}</Text>
      )}
      {entry.status !== "running" &&
        body &&
        (expanded ? (
          <Box flexDirection="column" paddingLeft={2}>
            {body.split("\n").map((line, i) => (
              <Text key={i} color={c.muted}>
                {line || " "}
              </Text>
            ))}
          </Box>
        ) : (
          <Text color={entry.status === "error" ? c.error : c.muted}>
            {"  "}ctrl+o to see full result
          </Text>
        ))}
    </Box>
  );
}

function SystemEntry({ text }: { text: string }) {
  const theme = useTheme();
  const c = theme.colors;
  const lines = text.split("\n");
  if (text.startsWith("Error:")) {
    return (
      <Box marginTop={1} paddingLeft={1}>
        <Text color={c.error}>{text}</Text>
      </Box>
    );
  }
  if (lines[0]?.startsWith("BigO")) {
    return (
      <Box flexDirection="column" marginTop={1} borderLeft borderLeftColor={c.accent} paddingLeft={1}>
        <Text bold color={c.accent}>{lines[0]}</Text>
        {lines.slice(1).map((l, i) => (
          <Text key={i} color={c.muted}>{l}</Text>
        ))}
      </Box>
    );
  }
  return (
    <Box marginTop={1} paddingLeft={1}>
      <Text color={c.muted}>{text}</Text>
    </Box>
  );
}

export function EntryView({
  entry,
  spinner,
  width = 80,
  showFullResults = false,
}: {
  entry: Entry;
  spinner: string;
  width?: number;
  showFullResults?: boolean;
}) {
  const theme: Theme = useTheme();
  const c = theme.colors;
  switch (entry.kind) {
    case "logo": {
      if (width < 38) {
        return (
          <Box marginTop={1} paddingLeft={1}>
            <Text bold color={c.accent}>{BIGO_LOGO_SHORT}</Text>
          </Box>
        );
      }
      const rowColors = [c.accent, c.accent, c.heading, c.link, c.info];
      return (
        <Box flexDirection="column" marginTop={1} paddingLeft={1}>
          {BIGO_LOGO_LINES.map((line, i) => (
            <Text key={i} color={rowColors[i] ?? c.accent}>{line}</Text>
          ))}
        </Box>
      );
    }
    case "subagent":
      return (
        <Box marginTop={1}>
          <SubagentCard entry={entry} spinner={spinner} expanded={showFullResults} />
        </Box>
      );
    case "user":
      return (
        <Box
          marginTop={1}
          borderLeft
          borderLeftColor={c.accent}
          paddingX={1}
        >
          <Text>
            <Text color={c.accent} bold>❯ </Text>
            <Text color={c.text} bold>{entry.text}</Text>
          </Text>
        </Box>
      );
    case "assistant":
      return (
        <Box marginTop={1} borderLeft borderLeftColor={c.border} paddingLeft={1}>
          <Markdown text={entry.text} width={Math.max(20, width - 4)} />
        </Box>
      );
    case "tool":
      return (
        <Box marginTop={1}>
          <ToolCard entry={entry} spinner={spinner} expanded={showFullResults} />
        </Box>
      );
    case "system":
      return <SystemEntry text={entry.text} />;
  }
}

export function PermissionPrompt({
  toolName,
  argsSummary,
  subagentLabel,
}: {
  toolName: string;
  argsSummary: string;
  subagentLabel?: string;
}) {
  const theme = useTheme();
  const c = theme.colors;
  return (
    <Box marginTop={1} borderLeft borderLeftColor={c.warning} paddingX={1}>
      <Text>
        {subagentLabel && (
          <>
            <Text color={c.warning} bold>{subagentLabel} asks: </Text>
          </>
        )}
        <Text color={c.warning} bold>Allow {toolName}</Text>{" "}
        <Text color={c.muted}>{argsSummary}</Text>{" "}
        <Text color={c.text}>
          ? [y]es once · [a]lways this session
          {toolName === "bash" ? " · [A]lways allow this command" : ""} · [n]o{" "}
        </Text>
      </Text>
    </Box>
  );
}

function wrappedLines(text: string, w: number): number {
  const width = Math.max(10, w);
  return text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / width)), 0);
}

/** Rough rendered height of an entry, used to keep the dynamic region within the terminal. */
export function estimateEntryLines(entry: Entry, width: number, expanded: boolean): number {
  switch (entry.kind) {
    case "logo":
      return width < 38 ? 2 : 6;
    case "user":
      return 1 + wrappedLines(entry.text, width - 4);
    case "assistant":
      return 1 + wrappedLines(entry.text, width - 5);
    case "system":
      return 1 + wrappedLines(entry.text, width - 3);
    case "subagent": {
      let lines = 2;
      if (entry.status !== "running" && (entry.result ?? entry.resultPreview)) {
        lines += expanded ? wrappedLines(entry.result ?? entry.resultPreview ?? "", width - 6) : 1;
      }
      return lines;
    }
    case "tool": {
      let lines = 2;
      if (entry.preview) {
        const n = entry.preview.split("\n").length;
        lines += Math.min(n, DIFF_PREVIEW_LINES) + (n > DIFF_PREVIEW_LINES ? 1 : 0);
      }
      if (entry.status !== "running" && (entry.result ?? entry.resultPreview)) {
        lines += expanded ? wrappedLines(entry.result ?? entry.resultPreview ?? "", width - 6) : 1;
      }
      return lines;
    }
  }
}

export function Transcript({
  entries,
  active,
  spinner,
  width,
  height,
  showFullResults = false,
}: {
  entries: Entry[];
  active: Entry[];
  spinner: string;
  width: number;
  height?: number;
  showFullResults?: boolean;
}) {
  // Keep the live region shorter than the terminal: Ink repaints overflowing
  // dynamic output into scrollback, duplicating lines (observed in practice).
  // Entries beyond the budget still land in <Static> scrollback at turn end.
  const budget = height ? Math.max(6, height - 8) : Number.POSITIVE_INFINITY;
  let used = 0;
  let firstKept = active.length;
  for (let i = active.length - 1; i >= 0; i--) {
    const lines = estimateEntryLines(active[i], width, showFullResults);
    if (i < active.length - 1 && used + lines > budget) break;
    used += lines;
    firstKept = i;
  }
  const visibleActive = active.slice(firstKept);
  const dropped = firstKept;
  const theme = useTheme();

  return (
    <Box flexDirection="column" width={width}>
      <Static items={entries}>
        {(entry: Entry) => (
          <EntryView key={entry.id} entry={entry} spinner={spinner} width={width} showFullResults={showFullResults} />
        )}
      </Static>
      <Box flexDirection="column">
        {dropped > 0 && (
          <Text color={theme.colors.muted}>
            ⋮ {dropped} earlier {dropped === 1 ? "entry" : "entries"} in this turn
          </Text>
        )}
        {visibleActive.map((entry) => (
          <EntryView key={entry.id} entry={entry} spinner={spinner} width={width} showFullResults={showFullResults} />
        ))}
      </Box>
    </Box>
  );
}
