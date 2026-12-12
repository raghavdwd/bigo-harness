import { Box, Text } from "ink";
import type { SubagentTaskSnapshot } from "../subagents/manager.js";
import { truncate } from "../util.js";
import { ICONS } from "./icons.js";
import { formatElapsed } from "./StatusBar.js";
import { useTheme } from "./theme.js";

/** Live subagent list rendered under the status bar; ↓ in the input jumps focus here. */
export function SubagentBar({
  tasks,
  focused,
  selectedId,
  openedId,
  spinner = "⠋",
  width,
}: {
  tasks: SubagentTaskSnapshot[];
  focused: boolean;
  selectedId: string | null;
  openedId: string | null;
  spinner?: string;
  width: number;
}) {
  const { colors: c } = useTheme();
  if (!tasks.length) return null;
  const running = tasks.filter((t) => t.status === "running").length;
  const opened = openedId ? tasks.find((t) => t.id === openedId) : undefined;
  const trailingLines = (text: string, count: number) => text.trim().split("\n").slice(-count).join("\n");
  return (
    <Box flexDirection="column" width={width} marginTop={1} paddingX={1}>
      <Text>
        <Text color={c.info} aria-hidden>{ICONS.subagent} </Text>
        <Text bold color={c.text}>Subagents</Text>
        <Text color={c.muted}> {running ? `${running} running` : `${tasks.length} finished`} · </Text>
        <Text color={focused ? c.accent : c.muted}>
          {focused ? "↑↓ select · Enter view · x/Ctrl-C stop · Esc back to input" : "↓ from input to jump here"}
        </Text>
      </Text>
      {tasks.map((t) => {
        const selected = focused && t.id === selectedId;
        const icon = t.status === "running" ? spinner : ICONS[t.status];
        const color = t.status === "done" ? c.success : t.status === "running" ? c.accent : t.status === "cancelled" ? c.warning : c.error;
        const detail = t.activity ?? t.description;
        return (
          <Box key={t.id} flexDirection="column">
            <Text wrap="truncate-end" backgroundColor={selected ? c.selectionBg : undefined}>
              <Text color={selected ? c.accent : c.muted}>{selected ? "❯ " : "  "}</Text>
              <Text color={color} bold aria-label={t.status}>{icon}</Text>{" "}
              <Text bold color={c.text}>{t.type}</Text>
              <Text color={c.muted}> · {t.id} · {t.status} · {formatElapsed((t.endedAt ?? Date.now()) - t.startedAt)}{detail ? ` · ${detail}` : ""}</Text>
            </Text>
            {opened?.id === t.id && (
              <Box flexDirection="column" paddingLeft={4}>
                <Text wrap="truncate-end" color={c.muted}>{truncate(t.description || t.prompt, 160)}</Text>
                <Text color={c.muted}>tool calls {t.toolCalls} · {t.background ? "background" : "foreground"}</Text>
                {t.recentActivities.slice(-5).map((a, i) => (
                  <Text key={i} wrap="truncate-end" color={c.muted}>{"  "}{a}</Text>
                ))}
                {t.partialText.trim() && <Text wrap="truncate-end" color={c.text}>{trailingLines(t.partialText, 3)}</Text>}
                {t.result && <Text wrap="truncate-end" color={c.success}>{truncate(t.result, 300)}</Text>}
                {t.error && <Text wrap="truncate-end" color={c.error}>{truncate(t.error, 300)}</Text>}
              </Box>
            )}
          </Box>
        );
      })}
    </Box>
  );
}
