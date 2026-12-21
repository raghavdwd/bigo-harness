import { Box, Static, Text, useIsScreenReaderEnabled, type DOMElement } from "ink";
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import stringWidth from "string-width";
import { DIFF_PREVIEW_LINES, TRANSCRIPT_PAGE_SIZE } from "../config/constants.js";
import { ICONS, toolIcon } from "./icons.js";
import { BIGO_LOGO_LINES, BIGO_LOGO_SHORT } from "./logo.js";
import { Markdown, estimateMarkdownTableLines, readMarkdownTable } from "./markdown.js";
import { formatElapsed } from "./StatusBar.js";
import { imageAttachmentLabel, type Entry } from "./state.js";
import { useTheme } from "./theme.js";
import { MouseTarget } from "./MouseTarget.js";
import type { Theme, ThemeColors } from "./themes.js";

const WORDMARK_MIN_WIDTH = 48;
const WORDMARK_SIDE_BY_SIDE_WIDTH = 72;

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

/** Truncate to a display width, ending with an ellipsis. */
export function truncateLine(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (stringWidth(text) <= maxWidth) return text;
  let out = "";
  let w = 0;
  for (const ch of text) {
    const cw = stringWidth(ch);
    if (w + cw > maxWidth - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

function ToolCard({
  entry,
  spinner,
  expanded,
  showExpandHint = false,
  width = 80,
}: {
  entry: Extract<Entry, { kind: "tool" }>;
  spinner: string;
  expanded: boolean;
  showExpandHint?: boolean;
  width?: number;
}) {
  const theme = useTheme();
  const c = theme.colors;
  const icon = entry.status === "running" ? spinner : ICONS[entry.status];
  const category = toolIcon(entry.name);
  const color = entry.status === "done" ? c.success : entry.status === "error" ? c.error : c.accent;
  const isBash = entry.name === "bash";
  const backgroundHint = width >= 48 ? " · Ctrl+B to background" : " · Ctrl+B";
  const hint = isBash && entry.status === "running" ? backgroundHint : "";
  const flatSummary = entry.argsSummary.replace(/\s*\n\s*/g, " ");
  const summary =
    isBash && !expanded
      ? truncateLine(flatSummary, width - stringWidth(`${icon} ${category} ${entry.name} ${hint}`) - 3)
      : flatSummary;
  return (
    <Box
      flexDirection="column"
      borderLeft
      borderLeftColor={color}
      paddingX={1}
    >
      <Text wrap={expanded ? "wrap" : "truncate-end"}>
        <Text color={color} bold aria-label={entry.status}>{icon}</Text>{" "}
        <Text color={c.info} aria-hidden>{category} </Text>
        <Text bold color={c.text}>{entry.name}</Text>
        <Text color={c.muted}>{summary ? ` ${summary}` : ""}{hint}</Text>
      </Text>
      {entry.preview && (!isBash || expanded) && <DiffText text={entry.preview} maxLines={expanded ? Infinity : DIFF_PREVIEW_LINES} />}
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
        ) : showExpandHint ? (
          <Text color={entry.status === "error" ? c.error : c.muted}>
            {"  "}ctrl+o to see full result
          </Text>
        ) : null)}
    </Box>
  );
}

function SubagentCard({
  entry,
  spinner,
  expanded,
  showExpandHint = false,
}: {
  entry: Extract<Entry, { kind: "subagent" }>;
  spinner: string;
  expanded: boolean;
  showExpandHint?: boolean;
}) {
  const theme = useTheme();
  const c = theme.colors;
  const icon = entry.status === "running" ? spinner : ICONS[entry.status];
  const color =
    entry.status === "done" ? c.success : entry.status === "running" ? c.accent : c.error;
  const body = entry.result ?? entry.resultPreview;
  return (
    <Box flexDirection="column" borderLeft borderLeftColor={color} paddingX={1}>
      <Text wrap={expanded ? "wrap" : "truncate-end"}>
        <Text color={color} bold aria-label={entry.status}>{icon}</Text>{" "}
        <Text color={c.info} aria-hidden>{ICONS.subagent} </Text>
        <Text bold color={c.text}>{entry.subagentType}</Text>
        <Text color={c.muted}> subagent · {entry.taskId}</Text>
        {entry.description ? <Text color={c.muted}> — {entry.description}</Text> : null}
      </Text>
      {entry.status === "running" && (
        <Text color={c.muted}>{"  "}{entry.activity ? `${ICONS.subagent} ${entry.activity}` : "running…"}</Text>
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
        ) : showExpandHint ? (
          <Text color={entry.status === "error" ? c.error : c.muted}>
            {"  "}ctrl+o to see full result
          </Text>
        ) : null)}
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

/** Completed tool/subagent entry whose result Ctrl+O can expand. */
export function isExpandableEntry(entry: Entry): boolean {
  return (
    (entry.kind === "tool" || entry.kind === "subagent") &&
    entry.status !== "running" &&
    Boolean(entry.result ?? entry.resultPreview)
  );
}

/** Id of the most recent expandable entry — the only one that shows the Ctrl+O hint. */
export function latestExpandableId(entries: Entry[], active: Entry[]): number | undefined {
  for (let i = active.length - 1; i >= 0; i--) if (isExpandableEntry(active[i])) return active[i].id;
  for (let i = entries.length - 1; i >= 0; i--) if (isExpandableEntry(entries[i])) return entries[i].id;
  return undefined;
}

function toolSpacing(previous: Entry | undefined): number {
  return previous?.kind === "tool" || previous?.kind === "subagent" ? 0 : 1;
}

export function EntryView({
  entry,
  spinner,
  width = 80,
  showFullResults = false,
  showExpandHint = false,
  toolMarginTop = 1,
}: {
  entry: Entry;
  spinner: string;
  width?: number;
  showFullResults?: boolean;
  showExpandHint?: boolean;
  toolMarginTop?: number;
}) {
  const theme: Theme = useTheme();
  const c = theme.colors;
  switch (entry.kind) {
    case "work":
      return (
        <Box marginTop={1} paddingLeft={1}>
          <Text color={c.muted} wrap="truncate-end">
            <Text color={c.accent} aria-label={showFullResults ? "Expanded" : "Collapsed"}>
              {showFullResults ? ICONS.expanded : ICONS.collapsed}
            </Text>{" "}{entry.elapsedMs === undefined ? "Work details" : `Worked for ${formatElapsed(entry.elapsedMs)}`} · Ctrl+O
          </Text>
        </Box>
      );
    case "welcome": {
      const showWordmark = width >= WORDMARK_MIN_WIDTH;
      const stacked = showWordmark && width < WORDMARK_SIDE_BY_SIDE_WIDTH;
      return (
        <Box
          marginTop={1}
          paddingX={1}
          width={width}
          flexDirection={stacked ? "column" : "row"}
          alignItems={stacked ? "stretch" : "center"}
          columnGap={showWordmark ? 4 : 2}
          rowGap={stacked ? 1 : 0}
        >
          <Box flexShrink={0} flexDirection="column">
            {showWordmark ? BIGO_LOGO_LINES.map((line, index) => (
              <Text key={index} color={index === BIGO_LOGO_LINES.length - 1 ? c.info : c.accent}>{line}</Text>
            )) : <Text bold color={c.accent}>{BIGO_LOGO_SHORT}</Text>}
          </Box>
          <Box flexShrink={1} minWidth={0} columnGap={2}>
            <Box flexShrink={1} minWidth={0} flexDirection="column">
              <Text wrap="truncate-middle" color={c.text}>{entry.project}</Text>
            </Box>
            {entry.resumed && (
              <Box flexShrink={0}>
                <Text color={c.muted}>Resumed</Text>
              </Box>
            )}
          </Box>
        </Box>
      );
    }
    case "subagent":
      return (
        <Box marginTop={toolMarginTop}>
          <SubagentCard entry={entry} spinner={spinner} expanded={showFullResults} showExpandHint={showExpandHint} />
        </Box>
      );
    case "user":
      return (
        <Box
          marginTop={1}
          alignSelf="flex-start"
          maxWidth={width}
          backgroundColor={c.userBg}
          borderLeft
          borderLeftColor={c.accent}
          paddingX={1}
        >
          <Text>
            <Text color={c.accent} bold aria-hidden>{ICONS.prompt} </Text>
            <Text color={c.text} bold>{entry.text}</Text>
            {entry.imageCount ? (
              <Text color={c.muted}>
                {entry.text ? " " : ""}<Text aria-hidden>{ICONS.attachment} </Text>{imageAttachmentLabel(entry.imageCount)}
              </Text>
            ) : null}
          </Text>
        </Box>
      );
    case "assistant":
      return (
        <Box marginTop={1} borderLeft borderLeftColor={c.border} paddingLeft={1}>
          <Markdown text={entry.text} width={Math.max(1, width - 4)} />
        </Box>
      );
    case "tool":
      return (
        <Box marginTop={toolMarginTop}>
          <ToolCard entry={entry} spinner={spinner} expanded={showFullResults} showExpandHint={showExpandHint} width={width} />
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
  onReview,
}: {
  toolName: string;
  argsSummary: string;
  subagentLabel?: string;
  onReview?: () => void;
}) {
  const theme = useTheme();
  const c = theme.colors;
  return (
    <Box marginTop={1} borderLeft borderLeftColor={c.warning} paddingX={1} flexWrap="wrap">
      <Text>
        <Text color={c.warning} bold aria-hidden>{ICONS.question} </Text>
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
      <MouseTarget onClick={onReview}>
        <Text color={c.accent}>[v] Review</Text>
      </MouseTarget>
    </Box>
  );
}

function wrappedLines(text: string, w: number): number {
  const width = Math.max(10, w);
  return text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / width)), 0);
}

function estimateMarkdownLines(text: string, width: number): number {
  let lines = 0;
  let hasContent = false;
  let inFence = false;
  let inPara = false;
  let inQuote = false;
  const source = text.split("\n");
  for (let index = 0; index < source.length; index++) {
    const raw = source[index];
    const line = raw.trim();
    if (inFence) {
      lines += wrappedLines(raw, width);
      if (/^```\s*$/.test(line)) inFence = false;
      continue;
    }
    if (!line) {
      inPara = false;
      inQuote = false;
      continue;
    }
    const marginTop = hasContent ? 1 : 0;
    hasContent = true;
    const table = readMarkdownTable(source, index);
    if (table) {
      lines += estimateMarkdownTableLines(table, width, marginTop);
      index = table.next - 1;
      inPara = inQuote = false;
      continue;
    }
    lines += wrappedLines(raw, width);
    if (/^```/.test(line)) {
      lines += marginTop;
      inFence = true;
      inPara = inQuote = false;
    } else if (/^#{1,6}\s/.test(line) || /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      lines += marginTop;
      inPara = inQuote = false;
    } else if (/^\s*>/.test(line)) {
      if (!inQuote) lines += marginTop;
      inQuote = true;
      inPara = false;
    } else if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      inPara = inQuote = false; // list items have no block margin
    } else {
      if (!inPara) lines += marginTop;
      inPara = true;
      inQuote = false;
    }
  }
  return lines;
}

/** Rough rendered height of an entry, used to keep the dynamic region within the terminal. */
export function estimateEntryLines(
  entry: Entry,
  width: number,
  expanded: boolean,
  { toolMarginTop = 1, showExpandHint = false }: { toolMarginTop?: number; showExpandHint?: boolean } = {},
): number {
  switch (entry.kind) {
    case "work":
      return 2;
    case "welcome":
      if (width < WORDMARK_MIN_WIDTH) return 2;
      return 1 + BIGO_LOGO_LINES.length + (width < WORDMARK_SIDE_BY_SIDE_WIDTH ? 2 : 0);
    case "user":
      return 1 + wrappedLines(
        entry.imageCount ? `${entry.text}${entry.text ? " " : ""}${ICONS.attachment} ${imageAttachmentLabel(entry.imageCount)}` : entry.text,
        width - 4,
      );
    case "assistant":
      return 1 + estimateMarkdownLines(entry.text, Math.max(1, width - 4));
    case "system":
      return 1 + wrappedLines(entry.text, width - 3);
    case "subagent": {
      let lines = 1 + toolMarginTop;
      if (entry.status === "running") return lines + 1;
      if (entry.result ?? entry.resultPreview) {
        lines += expanded ? wrappedLines(entry.result ?? entry.resultPreview ?? "", width - 6) : Number(showExpandHint);
      }
      return lines;
    }
    case "tool": {
      let lines = 1 + toolMarginTop;
      if (entry.preview && !(entry.name === "bash" && !expanded)) {
        if (entry.name === "bash") {
          lines += wrappedLines(entry.preview, width - 6);
        } else {
          const n = entry.preview.split("\n").length;
          lines += Math.min(n, DIFF_PREVIEW_LINES) + (n > DIFF_PREVIEW_LINES ? 1 : 0);
        }
      }
      if (entry.status !== "running" && (entry.result ?? entry.resultPreview)) {
        lines += expanded ? wrappedLines(entry.result ?? entry.resultPreview ?? "", width - 6) : Number(showExpandHint);
      }
      return lines;
    }
  }
}

interface TranscriptProps {
  entries: Entry[];
  active: Entry[];
  spinner: string;
  width: number;
  showFullResults?: boolean;
}

const ViewportEntry = memo(EntryView);

function transcriptPages(entries: Entry[]): Entry[][] {
  const pages: Entry[][] = [];
  for (let start = 0; start < entries.length; start += TRANSCRIPT_PAGE_SIZE) {
    pages.push(entries.slice(start, start + TRANSCRIPT_PAGE_SIZE));
  }
  return pages;
}

interface PageMeasurement {
  entries: Entry[];
  width: number;
  expanded: boolean;
  hintId?: number;
  focusedId?: number;
  selectedId?: number;
  expandedId?: number;
  firstToolMargin: number;
  height: number;
}

export const TranscriptViewport = memo(function TranscriptViewport({
  entries,
  active,
  spinner,
  width,
  showFullResults = false,
  offset,
  viewportHeight,
  viewportRef,
  contentRef,
  focusedEntryId,
  focusedEntryRef,
  foldCompletedWork = false,
  expandedWorkId,
  entryNodes,
  selectedEntryId,
  expandedEntryId,
}: TranscriptProps & {
  offset: number;
  viewportHeight?: number;
  viewportRef?: Ref<DOMElement>;
  contentRef?: Ref<DOMElement>;
  focusedEntryId?: number;
  focusedEntryRef?: RefObject<DOMElement | null>;
  foldCompletedWork?: boolean;
  expandedWorkId?: number;
  entryNodes?: Map<number, DOMElement>;
  selectedEntryId?: number;
  expandedEntryId?: number;
}) {
  const { colors } = useTheme();
  const screenReaderEnabled = useIsScreenReaderEnabled();
  const windowed = viewportHeight !== undefined && !screenReaderEnabled;
  const completedPages = useMemo(() => transcriptPages(entries), [entries]);
  const activePages = useMemo(() => transcriptPages(active), [active]);
  const visible = useCallback((entry: Entry) => {
    if (!foldCompletedWork || entry.id === focusedEntryId) return true;
    if (entry.workId !== undefined) return entry.workId === expandedWorkId;
    return entry.kind !== "tool" || !entry.detailOnly;
  }, [foldCompletedWork, expandedWorkId, focusedEntryId]);
  const completedHint = useMemo(() => latestExpandableId(entries.filter(visible), []), [entries, visible]);
  const hintEntryId = useMemo(() => latestExpandableId([], active.filter(visible)) ?? completedHint,
    [active, completedHint, visible]);
  const measurements = useRef(new WeakMap<Entry, PageMeasurement>());
  const pageNodes = useRef(new Map<Entry, DOMElement>());
  const [layoutVersion, setLayoutVersion] = useState(0);

  const pages = useMemo(() => {
    let previous: Entry | undefined;
    return [...completedPages, ...activePages].flatMap((source) => {
      const pageEntries = foldCompletedWork ? source.filter(visible) : source;
      if (!pageEntries.length) return [];
      const first = source[0];
      const firstToolMargin = toolSpacing(previous);
      previous = pageEntries.at(-1);
      const expanded = showFullResults && pageEntries.some((entry) => entry.kind === "tool" || entry.kind === "subagent");
      const hintId = expanded ? undefined : pageEntries.find((entry) => entry.id === hintEntryId)?.id;
      const focusedId = pageEntries.find((entry) => entry.id === focusedEntryId)?.id;
      const selectedId = pageEntries.find((entry) => entry.id === selectedEntryId)?.id;
      const expandedId = selectedId === expandedEntryId ? selectedId : undefined;
      const cached = windowed ? measurements.current.get(first) : undefined;
      const height = cached && cached.width === width && cached.expanded === expanded &&
        cached.hintId === hintId && cached.focusedId === focusedId && cached.selectedId === selectedId &&
        cached.expandedId === expandedId && cached.firstToolMargin === firstToolMargin &&
        (cached.entries === pageEntries || (cached.entries.length === pageEntries.length &&
          cached.entries.every((entry, index) => entry === pageEntries[index])))
        ? cached.height
        : undefined;
      return [{ first, entries: pageEntries, width, expanded, hintId, focusedId, selectedId, expandedId, firstToolMargin, height }];
    });
  }, [completedPages, activePages, width, showFullResults, hintEntryId, focusedEntryId, selectedEntryId, expandedEntryId, windowed, layoutVersion,
    foldCompletedWork, visible]);

  useLayoutEffect(() => {
    if (!windowed) return;
    let measured = false;
    for (const page of pages) {
      if (page.height !== undefined) continue;
      const height = pageNodes.current.get(page.first)?.yogaNode?.getComputedHeight();
      if (height === undefined) continue;
      measurements.current.set(page.first, { ...page, height });
      measured = true;
    }
    if (measured) setLayoutVersion((version) => version + 1);
  }, [pages, windowed]);

  const children: ReactNode[] = [];
  let top = 0;
  let gap = 0;
  const bottom = offset + Math.max(1, viewportHeight ?? 1);
  for (const page of pages) {
    const { first, entries: pageEntries, expanded, hintId, focusedId, firstToolMargin, height } = page;
    // Measured offscreen pages keep their exact height without mounting their entries.
    if (height !== undefined && focusedId === undefined && (top + height <= offset || top >= bottom)) {
      gap += height;
    } else {
      if (gap) children.push(<Box key={`gap-${first.id}`} height={gap} flexShrink={0} />);
      gap = 0;
      children.push(
        <Box
          key={first.id}
          ref={windowed && height === undefined ? (node) => {
            if (node) pageNodes.current.set(first, node);
            else pageNodes.current.delete(first);
          } : undefined}
          flexDirection="column"
          flexShrink={0}
        >
          {pageEntries.map((entry, index) => {
            const focused = entry.id === focusedId;
            const workSummary = entry.kind === "work";
            const view = (
              <ViewportEntry
                key={entry.id}
                entry={entry}
                spinner={(entry.kind === "tool" || entry.kind === "subagent") && entry.status === "running" ? spinner : ""}
                width={width}
                showFullResults={workSummary ? entry.id === expandedWorkId :
                  entry.id === selectedEntryId ? entry.id === expandedEntryId : expanded || focused || entry.workId !== undefined}
                showExpandHint={entry.id === hintId}
                toolMarginTop={index === 0 ? firstToolMargin : toolSpacing(pageEntries[index - 1])}
              />
            );
            return focused || entryNodes ? (
              <Box
                key={entry.id}
                backgroundColor={entry.id === selectedEntryId ? colors.selectionBg : undefined}
                ref={(node) => {
                  if (focused && focusedEntryRef) focusedEntryRef.current = node;
                  if (entryNodes) {
                    if (node) entryNodes.set(entry.id, node);
                    else entryNodes.delete(entry.id);
                  }
                }}
                flexDirection="column"
                flexShrink={0}
              >{view}</Box>
            ) : view;
          })}
        </Box>,
      );
    }
    top += height ?? 0;
  }
  if (gap) children.push(<Box key="trailing-gap" height={gap} flexShrink={0} />);

  return (
    <Box ref={viewportRef} flexDirection="column" width={width} overflowY="hidden" contentOffsetY={offset}>
      <Box ref={contentRef} flexDirection="column" flexShrink={0}>{children}</Box>
    </Box>
  );
});

export function Transcript({
  entries,
  active,
  spinner,
  width,
  height,
  showFullResults = false,
  chromeLines = 8,
}: TranscriptProps & {
  height?: number;
  chromeLines?: number;
}) {
  const budget = height ? Math.max(4, height - chromeLines) : Number.POSITIVE_INFINITY;
  const hintEntryId = latestExpandableId(entries, active);
  const previousCompleted = entries.at(-1);

  // Inline: completed entries go to <Static> scrollback; the live region is
  // height-budgeted (no indicator line — it was the line Ink kept repainting
  // into scrollback once it scrolled off the top of the live region).
  let used = 0;
  let firstKept = active.length;
  for (let i = active.length - 1; i >= 0; i--) {
    const lines = estimateEntryLines(active[i], width, showFullResults, {
      toolMarginTop: toolSpacing(active[i - 1] ?? previousCompleted),
      showExpandHint: active[i].id === hintEntryId,
    });
    if (i < active.length - 1 && used + lines > budget) break;
    used += lines;
    firstKept = i;
  }
  const visibleActive = active.slice(firstKept);

  return (
    <Box flexDirection="column" width={width}>
      <Static items={entries}>
        {(entry: Entry, index: number) => (
          <EntryView
            key={entry.id}
            entry={entry}
            spinner={spinner}
            width={width}
            showFullResults={showFullResults}
            showExpandHint={entry.id === hintEntryId}
            toolMarginTop={toolSpacing(entries[index - 1])}
          />
        )}
      </Static>
      <Box flexDirection="column">
        {visibleActive.map((entry, index) => (
          <EntryView
            key={entry.id}
            entry={entry}
            spinner={spinner}
            width={width}
            showFullResults={showFullResults}
            showExpandHint={entry.id === hintEntryId}
            toolMarginTop={toolSpacing(active[firstKept + index - 1] ?? previousCompleted)}
          />
        ))}
      </Box>
    </Box>
  );
}
