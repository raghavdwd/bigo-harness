import { Box, Static, Text } from "ink";
import { DIFF_PREVIEW_LINES } from "../config/constants.js";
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
      backgroundColor={c.toolBg}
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
    case "user":
      return (
        <Box
          marginTop={1}
          backgroundColor={c.userBg}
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
}: {
  toolName: string;
  argsSummary: string;
}) {
  const theme = useTheme();
  const c = theme.colors;
  return (
    <Box marginTop={1} backgroundColor={c.toolBg} borderLeft borderLeftColor={c.warning} paddingX={1}>
      <Text>
        <Text color={c.warning} bold>Allow {toolName}</Text>{" "}
        <Text color={c.muted}>{argsSummary}</Text>{" "}
        <Text color={c.text}>? [y/n] </Text>
      </Text>
    </Box>
  );
}

export function Transcript({
  entries,
  active,
  spinner,
  width,
  showFullResults = false,
}: {
  entries: Entry[];
  active: Entry[];
  spinner: string;
  width: number;
  showFullResults?: boolean;
}) {
  return (
    <Box flexDirection="column" width={width}>
      <Static items={entries}>
        {(entry: Entry) => (
          <EntryView key={entry.id} entry={entry} spinner={spinner} width={width} showFullResults={showFullResults} />
        )}
      </Static>
      <Box flexDirection="column">
        {active.map((entry) => (
          <EntryView key={entry.id} entry={entry} spinner={spinner} width={width} showFullResults={showFullResults} />
        ))}
      </Box>
    </Box>
  );
}
