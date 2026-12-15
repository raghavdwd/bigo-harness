import { Box, Text } from "ink";
import type { RequestMetrics } from "../agent/types.js";
import type { PermissionMode } from "../permissions.js";
import type { ThinkingLevel } from "../thinking.js";
import { ICONS } from "./icons.js";
import { cachedPercent, formatContextFill, formatCost, formatTokens, type UsageTotals } from "./state.js";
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
  compacting,
  elapsedMs,
  tick,
  model,
  providerId,
  usage,
  permissionMode,
  thinkingLevel,
  thinkingSupported,
  keyMissing,
  showFullResults,
  scrolled,
  bashRunning,
  width,
  request,
  contextWindow,
}: {
  running: boolean;
  reviewingSteps?: boolean;
  compacting?: boolean;
  elapsedMs: number;
  tick: number;
  model: string;
  providerId?: string;
  usage: UsageTotals;
  request?: RequestMetrics;
  contextWindow?: number;
  permissionMode: PermissionMode;
  thinkingLevel?: ThinkingLevel;
  thinkingSupported?: boolean;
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
  const ctxUsed = request?.promptTokens;
  const ctxPct = ctxUsed !== undefined && contextWindow ? Math.round((ctxUsed / contextWindow) * 100) : undefined;
  const ctxColor = ctxPct === undefined ? c.muted : ctxPct >= 85 ? c.error : ctxPct >= 60 ? c.warning : c.muted;
  const cached = request?.cachedTokens;
  const cachePct = cachedPercent(ctxUsed ?? 0, cached);
  const cacheWrites = request?.cacheCreationTokens;
  const level = thinkingLevel ?? "off";
  const sent = request?.thinking?.sent;
  const thinkingNote = sent === "rejected" ? " rejected"
    : sent === "unsupported" || (sent === undefined && thinkingSupported === false) ? " unsupported" : "";
  const activeModel = request?.model ?? model;
  const modeColor = permissionMode === "yolo" ? c.warning
    : permissionMode === "accept-edits" ? c.info
    : permissionMode === "plan" ? c.success
    : c.text;
  return (
    <Box width={width} marginTop={1} paddingX={1} flexDirection="column">
      <Box justifyContent="space-between" columnGap={2}>
        <Box flexShrink={0} maxWidth={Math.max(0, width - 2)}>
          <Text wrap="truncate-end" color={c.text}>
            {compacting ? (
              <Text color={c.accent}><Text aria-hidden>{frame} </Text>Compacting context window…</Text>
            ) : reviewingSteps ? (
              <Text color={c.warning}><Text aria-hidden>{ICONS.paused} </Text>Paused for review</Text>
            ) : running ? (
              <><Text color={c.accent} bold aria-hidden>{frame} </Text>Running… {formatElapsed(elapsedMs)}</>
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
            {(running || compacting) && !reviewingSteps && width >= 100 && <Text color={c.muted}> · Ctrl+C to interrupt</Text>}
            {running && !reviewingSteps && bashRunning && width >= 100 && <Text color={c.muted}> · Ctrl+B background</Text>}
          </Text>
        </Box>
        <Text wrap="truncate-middle" color={c.muted}>
          {providerId && width >= 68 && <Text>{providerId} · </Text>}
          <Text color={c.text}>{activeModel}</Text>
          {activeModel !== model && <Text color={c.warning}> fallback</Text>}
          {showFullResults && <Text color={c.accent}> · Ctrl+O full</Text>}
        </Text>
      </Box>
      <Box flexWrap="wrap" columnGap={2}>
        <Text color={ctxColor}>ctx {formatContextFill(request, contextWindow)}{ctxPct === undefined ? "" : ` (${ctxPct}%)`}</Text>
        <Text color={cached ? c.success : c.muted}>
          cache {cached === undefined ? "?" : cachePct === undefined ? formatTokens(cached) : `${cachePct}% (${formatTokens(cached)})`}
          {cacheWrites ? ` +${formatTokens(cacheWrites)} write` : ""}
        </Text>
        <Text color={thinkingNote ? c.warning : c.accent}>
          think:{level}{request?.thinking && request.thinking.requested !== level
            ? ` (last: ${request.thinking.requested}${thinkingNote})` : thinkingNote}
        </Text>
        {width >= 80 && (tokens > 0 || usage.costUsd !== undefined) && (
          <Text color={c.muted}>
            session {formatTokens(tokens)} tok{usage.costUsd === undefined ? "" : ` · ${usage.estimatedCostUsd !== undefined ? "~" : ""}${formatCost(usage.costUsd)}`}
          </Text>
        )}
      </Box>
    </Box>
  );
}
