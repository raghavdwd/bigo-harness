import { Box, Text } from "ink";
import type { PermissionMode } from "../permissions.js";
import { cachedPercent, formatCost, formatTokens, type UsageTotals } from "./state.js";
import { useTheme } from "./theme.js";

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
  permissionMode,
  keyMissing,
  showFullResults,
  scrolled,
  width,
}: {
  running: boolean;
  elapsedMs: number;
  tick: number;
  model: string;
  providerId?: string;
  usage: UsageTotals;
  permissionMode: PermissionMode;
  keyMissing?: boolean;
  showFullResults?: boolean;
  scrolled?: boolean;
  width: number;
}) {
  const theme = useTheme();
  const c = theme.colors;
  const frame = SPINNER_FRAMES[tick % SPINNER_FRAMES.length];
  const tokens = usage.promptTokens + usage.completionTokens;
  const cachePct = cachedPercent(usage.promptTokens, usage.cachedTokens);
  const costColor =
    usage.costUsd === undefined ? c.muted : usage.costUsd === 0 ? c.success : c.warning;
  return (
    <Box
      justifyContent="space-between"
      width={width}
      marginTop={1}
      paddingX={1}
    >
      <Text>
        {running ? (
          <>
            <Text color={c.accent} bold>{frame}</Text>{" "}
            <Text color={c.text}>Thinking… {formatElapsed(elapsedMs)}</Text>{" "}
            <Text color={c.muted}>· Ctrl-C to interrupt</Text>
            {scrolled && <Text color={c.muted}> · ↑ scrolled (PgDn/Ctrl+↓)</Text>}
          </>
        ) : (
          <>
            <Text color={c.success}>● </Text>
            <Text color={c.muted}>ready · Shift+Tab: mode</Text>
            {scrolled && <Text color={c.muted}> · ↑ scrolled (PgDn/Ctrl+↓)</Text>}
          </>
        )}
      </Text>
      <Text>
        {providerId && (
          <>
            <Text color={keyMissing ? c.warning : c.accent} bold>{providerId}</Text>
            <Text color={c.muted}> · </Text>
          </>
        )}
        <Text color={c.text}>{model}</Text>
        <Text color={c.muted}> · {formatTokens(tokens)} tok</Text>
        {cachePct !== undefined && (
          <>
            <Text color={c.muted}> · cache </Text>
            <Text color={cachePct > 0 ? c.success : c.muted}>{cachePct}%</Text>
            {width >= 140 && (
              <Text color={c.muted}> ({formatTokens(usage.cachedTokens ?? 0)})</Text>
            )}
          </>
        )}
        {width >= 140 && usage.cacheCreationTokens !== undefined && usage.cacheCreationTokens > 0 && (
          <Text color={c.muted}> · +{formatTokens(usage.cacheCreationTokens)} write</Text>
        )}
        <Text color={c.muted}> · </Text>
        <Text color={costColor}>{formatCost(usage.costUsd)}</Text>
        <Text color={c.muted}> · </Text>
        <Text
          color={
            permissionMode === "yolo"
              ? c.warning
              : permissionMode === "accept-edits"
                ? c.info
                : permissionMode === "plan"
                  ? c.success
                  : c.muted
          }
          bold={permissionMode === "yolo"}
        >
          {permissionMode === "yolo" ? "⚠ yolo" : permissionMode}
        </Text>
        {keyMissing && (
          <>
            <Text color={c.muted}> · </Text>
            <Text color={c.warning}>no key — /providers to set</Text>
          </>
        )}
        {showFullResults && (
          <>
            <Text color={c.muted}> · </Text>
            <Text color={c.accent}>ctrl+o full</Text>
          </>
        )}
      </Text>
    </Box>
  );
}
