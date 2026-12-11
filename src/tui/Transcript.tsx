import { Box, Static, Text } from "ink";
import { ACCENT_COLOR, DIFF_PREVIEW_LINES } from "../config/constants.js";
import { Markdown } from "./markdown.js";
import type { Entry } from "./state.js";

const ACCENT = ACCENT_COLOR;

export function diffLineColor(line: string): string | undefined {
  if (line.startsWith("---") || line.startsWith("+++")) return "gray";
  if (line.startsWith("@@")) return "cyan";
  if (line.startsWith("+")) return "green";
  if (line.startsWith("-")) return "red";
  return undefined;
}

export function DiffText({ text, maxLines = DIFF_PREVIEW_LINES }: { text: string; maxLines?: number }) {
  const lines = text.split("\n");
  const shown = lines.slice(0, maxLines);
  return (
    <Box flexDirection="column">
      {shown.map((line, i) => (
        <Text key={i} color={diffLineColor(line)} dimColor={!diffLineColor(line)}>
          {line}
        </Text>
      ))}
      {lines.length > maxLines && (
        <Text dimColor>… (+{lines.length - maxLines} more lines)</Text>
      )}
    </Box>
  );
}

function ToolCard({ entry, spinner }: { entry: Extract<Entry, { kind: "tool" }>; spinner: string }) {
  const icon =
    entry.status === "running" ? spinner : entry.status === "done" ? "✓" : "✗";
  const color = entry.status === "done" ? "green" : entry.status === "error" ? "red" : ACCENT;
  return (
    <Box flexDirection="column">
      <Text>
        <Text color={color}>{icon}</Text> <Text bold>{entry.name}</Text>{" "}
        <Text dimColor>{entry.argsSummary}</Text>
      </Text>
      {entry.preview && (
        <Box paddingLeft={2}>
          <DiffText text={entry.preview} />
        </Box>
      )}
      {entry.resultPreview && entry.status !== "running" && (
        <Box paddingLeft={2}>
          {entry.resultPreview.split("\n").map((line, i) => (
            <Text key={i} dimColor>
              {line}
            </Text>
          ))}
        </Box>
      )}
    </Box>
  );
}

export function EntryView({
  entry,
  spinner,
  width = 80,
}: {
  entry: Entry;
  spinner: string;
  width?: number;
}) {
  switch (entry.kind) {
    case "user":
      return (
        <Box marginTop={1}>
          <Text>
            <Text color={ACCENT} bold>❯ </Text>
            {entry.text}
          </Text>
        </Box>
      );
    case "assistant":
      return (
        <Box marginTop={1} paddingLeft={2}>
          <Markdown text={entry.text} width={Math.max(20, width - 4)} />
        </Box>
      );
    case "tool":
      return (
        <Box marginTop={1} paddingLeft={2}>
          <ToolCard entry={entry} spinner={spinner} />
        </Box>
      );
    case "system":
      return (
        <Box marginTop={1}>
          <Text dimColor>{entry.text}</Text>
        </Box>
      );
  }
}

export function PermissionPrompt({
  toolName,
  argsSummary,
}: {
  toolName: string;
  argsSummary: string;
}) {
  return (
    <Box marginTop={1}>
      <Text color="yellow">
        Allow <Text bold>{toolName}</Text> <Text dimColor>{argsSummary}</Text> ? [y/n]{" "}
      </Text>
    </Box>
  );
}

export function Transcript({
  entries,
  active,
  spinner,
  width,
}: {
  entries: Entry[];
  active: Entry[];
  spinner: string;
  width: number;
}) {
  return (
    <Box flexDirection="column" width={width}>
      <Static items={entries}>
        {(entry: Entry) => <EntryView key={entry.id} entry={entry} spinner={spinner} width={width} />}
      </Static>
      <Box flexDirection="column">
        {active.map((entry) => (
          <EntryView key={entry.id} entry={entry} spinner={spinner} width={width} />
        ))}
      </Box>
    </Box>
  );
}
