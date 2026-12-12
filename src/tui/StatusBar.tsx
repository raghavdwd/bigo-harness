import { Box, Text } from "ink";
import type { PermissionMode } from "../permissions.js";
import type { ThinkingLevel } from "../thinking.js";
import { ICONS } from "./icons.js";
import { cachedPercent, formatCost, formatTokens, type UsageTotals } from "./state.js";
import { DEFAULT_CONTEXT_TOKENS } from "../config/constants.js";
import { useTheme } from "./theme.js";

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const PERMISSION_ICONS: Record<PermissionMode, string> = {
  ask: ICONS.question,
  "accept-edits": ICONS.edit,
  plan: ICONS.file,
  yolo: ICONS.warning,
};

export function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${s % 60}s`;
}

export function StatusBar({
  running,
  reviewingSteps,
  elapsedMs,
  tick,
  model,
  providerId,
  usage,
  permissionMode,
  thinkingLevel,
  keyMissing,
  showFullResults,
  scrolled,
  bashRunning,
  width,
  lastPromptTokens,
  contextWindow,
}: {
  running: boolean;
  reviewingSteps?: boolean;
  elapsedMs: number;
  tick: number;
  model: string;
  providerId?: string;
  usage: UsageTotals;
  /** Prompt tokens of the last provider request (ctx meter); falls back to cumulative usage. */
  lastPromptTokens?: number;
  /** Model context window in tokens; defaults to 200k. */
  contextWindow?: number;
  permissionMode: PermissionMode;
  thinkingLevel?: ThinkingLevel;
  keyMissing?: boolean;
  showFullResults?: boolean;
  scrolled?: boolean;
  /** A foreground bash command is running and can be detached with Ctrl+B. */
  bashRunning?: boolean;
  width: number;
}) {
  const theme = useTheme();
  const c = theme.colors;
  const frame = SPINNER_FRAMES[tick % SPINNER_FRAMES.length];
  const tokens = usage.promptTokens + usage.completionTokens;
  const ctxUsed = lastPromptTokens ?? usage.lastPromptTokens;
  const ctxWindow = contextWindow ?? DEFAULT_CONTEXT_TOKENS;
  const ctxPct = ctxUsed !== undefined && ctxWindow > 0 ? Math.min(100, Math.round((ctxUsed / ctxWindow) * 100)) : undefined;
  const ctxColor = ctxPct === undefined ? c.muted : ctxPct >= 85 ? c.error : ctxPct >= 60 ? c.warning : c.muted;
  const cachePct = cachedPercent(usage.cacheAccountedPromptTokens ?? usage.promptTokens, usage.cachedTokens);
  const cacheWrites = usage.cacheCreationTokens ?? 0;
  const modeColor = permissionMode === "yolo" ? c.warning
    : permissionMode === "accept-edits" ? c.info
    : permissionMode === "plan" ? c.success
    : c.text;
  return (
    <Box
      justifyContent="space-between"
      width={width}
      marginTop={1}
      paddingX={1}
      columnGap={2}
    >
      <Box flexShrink={0} maxWidth={Math.max(0, width - 2)} flexDirection="column">
        <Text wrap="truncate-end" color={c.text}>
          {reviewingSteps ? (
            <Text color={c.warning}><Text aria-hidden>{ICONS.paused} </Text>Paused for review</Text>
          ) : running ? (
            <>
              <Text color={c.accent} bold aria-hidden>{frame} </Text>Thinking… {formatElapsed(elapsedMs)}
            </>
          ) : keyMissing ? (
            <Text color={c.warning}><Text aria-hidden>{ICONS.warning} </Text>no key · /providers</Text>
          ) : (
            <><Text color={c.success} aria-hidden>{ICONS.ready} </Text>ready</>
          )}
          <Text color={c.muted}> · </Text>
          <Text color={modeColor} bold={permissionMode === "yolo"}>
            <Text aria-hidden>{PERMISSION_ICONS[permissionMode]} </Text>{permissionMode}
          </Text>
          {scrolled && <Text color={c.muted}> · ↑ scrolled{width >= 100 ? " (PgDn/Ctrl+↓)" : ""}</Text>}
          {running && !reviewingSteps && width >= 100 && <Text color={c.muted}> · Ctrl+C to interrupt</Text>}
          {running && !reviewingSteps && bashRunning && width >= 100 && <Text color={c.muted}> · Ctrl+B background</Text>}
        </Text>
      </Box>
      <Box flexShrink={1} minWidth={0} flexDirection="column">
        <Text wrap="truncate-middle" color={c.muted}>
          {providerId && width >= 68 && <Text>{providerId} · </Text>}
          <Text color={c.text}>{model}</Text>
          {tokens > 0 && width >= 60 && <Text> · {formatTokens(tokens)} tok</Text>}
          {ctxPct !== undefined && width >= 100 && (
            <Text> · ctx <Text color={ctxColor}>{ctxPct}%</Text></Text>
          )}
          {cachePct !== undefined && width >= 80 && (
            <>
              <Text> · cache </Text>
              <Text color={cachePct > 0 ? c.success : c.muted}>{cachePct}%</Text>
              {width >= 140 && <Text> ({formatTokens(usage.cachedTokens ?? 0)})</Text>}
            </>
          )}
          {width >= 140 && cacheWrites > 0 && (
            <Text> · +{formatTokens(cacheWrites)} write</Text>
          )}
          {usage.costUsd !== undefined && width >= 72 && (
            <Text> · <Text color={usage.costUsd === 0 ? c.success : c.warning}>{usage.estimatedCostUsd !== undefined ? "~" : ""}{formatCost(usage.costUsd)}</Text></Text>
          )}
          {thinkingLevel && thinkingLevel !== "off" && (
            <Text color={c.accent}> · think:{thinkingLevel}</Text>
          )}
          {showFullResults && <Text color={c.accent}> · Ctrl+O full</Text>}
        </Text>
      </Box>
    </Box>
  );
}
