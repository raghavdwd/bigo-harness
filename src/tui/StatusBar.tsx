import { Box, Text } from "ink";
import { ACCENT_COLOR } from "../config/constants.js";
import { formatCost, formatTokens, type UsageTotals } from "./state.js";

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${s % 60}s`;
}

export function StatusBar({
  running,
  elapsedMs,
  tick,
  model,
  providerId,
  usage,
  autoAllow,
  width,
}: {
  running: boolean;
  elapsedMs: number;
  tick: number;
  model: string;
  providerId?: string;
  usage: UsageTotals;
  autoAllow: boolean;
  width: number;
}) {
  const frame = SPINNER_FRAMES[tick % SPINNER_FRAMES.length];
  const tokens = usage.promptTokens + usage.completionTokens;
  return (
    <Box justifyContent="space-between" width={width} marginTop={1}>
      <Text>
        {running ? (
          <>
            <Text color={ACCENT_COLOR}>{frame}</Text>{" "}
            <Text>Thinking… {formatElapsed(elapsedMs)}</Text>{" "}
            <Text dimColor>· Ctrl-C to interrupt</Text>
          </>
        ) : (
          <Text dimColor>ready</Text>
        )}
      </Text>
      <Text dimColor>
        {providerId ? `${providerId} · ` : ""}
        {model} · {formatTokens(tokens)} tok · {formatCost(usage.costUsd)} ·{" "}
        {autoAllow ? "--yes" : "ask"}
      </Text>
    </Box>
  );
}
