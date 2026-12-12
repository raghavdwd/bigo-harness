import { Box, Text } from "ink";
import type { BackgroundTaskInfo } from "../tools/background.js";
import { ICONS } from "./icons.js";
import { formatElapsed } from "./StatusBar.js";
import { useTheme } from "./theme.js";

/** Live list of background bash tasks, rendered under the status bar. */
export function BackgroundBar({
  tasks,
  spinner = "⠋",
  width,
}: {
  tasks: BackgroundTaskInfo[];
  spinner?: string;
  width: number;
}) {
  const { colors: c } = useTheme();
  const running = tasks.filter((t) => t.status === "running");
  const finished = tasks.filter((t) => t.status !== "running").sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  const shown = [...running, ...(running.length ? [] : finished.slice(0, 1))];
  if (!shown.length) return null;
  return (
    <Box flexDirection="column" width={width} marginTop={1} paddingX={1}>
      {shown.map((t) => {
        const elapsed = (t.endedAt ?? Date.now()) - t.startedAt;
        const command = t.command.replace(/\s*\n\s*/g, " ");
        const cmd = command.length > 60 ? `${command.slice(0, 57)}…` : command;
        if (t.status === "running") {
          return (
            <Text key={t.id} wrap="truncate">
              <Text color={c.accent} aria-label="Running">{spinner}</Text>{" "}
              <Text color={c.info} aria-hidden>{ICONS.shell} </Text>
              <Text color={c.text}>{t.id}</Text>
              <Text color={c.muted}> · {cmd} · {formatElapsed(elapsed)}</Text>
            </Text>
          );
        }
        const ok = t.status === "done";
        const detail = t.signal ? `killed (${t.signal})` : `exit ${t.exitCode ?? "?"}`;
        return (
          <Text key={t.id} wrap="truncate">
            <Text color={ok ? c.success : c.error} aria-label={t.status}>{ok ? ICONS.done : ICONS.error}</Text>{" "}
            <Text color={c.info} aria-hidden>{ICONS.shell} </Text>
            <Text color={c.muted}>{t.id} · {cmd} · {detail} · {formatElapsed(elapsed)}</Text>
          </Text>
        );
      })}
    </Box>
  );
}
