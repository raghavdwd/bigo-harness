import { stripVTControlCharacters } from "node:util";
import { useRef, useState, type ReactNode } from "react";
import { Box, Text, useBoxMetrics, useInput, useWindowSize, type DOMElement, type Key } from "ink";
import { InputBox } from "./InputBox.js";
import { diffLineStyle, TranscriptViewport } from "./Transcript.js";
import { windowRange, type Entry, type PendingPermission } from "./state.js";
import { useTheme } from "./theme.js";
import { MouseTarget } from "./MouseTarget.js";

export function Panel({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  const { colors } = useTheme();
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={colors.accent} paddingX={1}>
      <Text color={colors.accent} bold wrap="truncate-end">{title}</Text>
      {children}
      <Text color={colors.muted} wrap="truncate-end">{hint}</Text>
    </Box>
  );
}

export function ActionMenu({ title, items, empty, hint, onClose, onSelect, onAction }: {
  title: string;
  items: readonly string[];
  empty: string;
  hint?: string;
  onClose: () => void;
  onSelect: (index: number) => void;
  onAction?: (index: number, input: string, key: Key) => number | void;
}) {
  const { colors } = useTheme();
  const { rows } = useWindowSize();
  const [index, setIndex] = useState(0);
  const selected = Math.min(index, Math.max(0, items.length - 1));
  const [first, last] = windowRange(items.length, selected, Math.max(1, Math.min(8, rows - 7)));
  useInput((input, key) => {
    if (key.eventType === "release") return;
    if (key.escape || (key.ctrl && input === "c")) return onClose();
    if (!items.length) return;
    if (key.return) return onSelect(selected);
    if (key.upArrow || key.downArrow) {
      if (key.shift) {
        const next = onAction?.(selected, input, key);
        if (next !== undefined) setIndex(next);
      } else {
        const direction = key.upArrow ? -1 : 1;
        setIndex((index) => (Math.min(index, items.length - 1) + direction + items.length) % items.length);
      }
    } else {
      const next = onAction?.(selected, input, key);
      if (next !== undefined) setIndex(next);
    }
  });
  return (
    <Panel title={title} hint={hint ?? "↑↓ select · Enter open · Esc close"}>
      {items.length === 0 && <Text color={colors.muted}>{empty}</Text>}
      {items.slice(first, last).map((text, i) => {
        const active = first + i === selected;
        return (
          <MouseTarget key={first + i} backgroundColor={active ? colors.selectionBg : undefined} onClick={() => onSelect(first + i)}>
            <Text color={active ? colors.text : colors.muted} wrap="truncate-end">
              {active ? "❯ " : "  "}{stripVTControlCharacters(text).replace(/\s+/g, " ")}
            </Text>
          </MouseTarget>
        );
      })}
    </Panel>
  );
}

export function DiffPage({ title, text, hint, onClose, onAction, actions }: {
  title: string;
  text: string;
  hint: string;
  onClose: () => void;
  onAction?: (input: string, key: Key) => void;
  actions?: { label: string; run: () => void }[];
}) {
  const { colors } = useTheme();
  const { rows } = useWindowSize();
  const lines = stripVTControlCharacters(text).split("\n");
  const pageSize = Math.max(1, rows - (actions?.length ? 8 : 7));
  const largestOffset = Math.max(0, lines.length - pageSize);
  const [offset, setOffset] = useState(0);
  const [column, setColumn] = useState(0);
  const top = Math.min(offset, largestOffset);
  useInput((input, key) => {
    if (key.eventType === "release") return;
    if (key.escape) return onClose();
    if (key.home || key.end) return setOffset(key.home ? 0 : largestOffset);
    if (key.leftArrow || key.rightArrow) {
      const delta = key.leftArrow ? -16 : 16;
      const maxColumn = Math.max(...lines.slice(top, top + pageSize).map((line) => line.length), 0);
      return setColumn((current) => Math.min(Math.max(0, maxColumn - 1), Math.max(0, current + delta)));
    }
    if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) {
      const delta = (key.pageUp || key.pageDown ? pageSize : 1) * (key.upArrow || key.pageUp ? -1 : 1);
      return setOffset((current) => Math.min(largestOffset, Math.max(0, current + delta)));
    }
    const file = input === "[" || input === "]";
    if (file || input === "{" || input === "}") {
      const marks = lines.flatMap((line, i) => {
        const match = file
          ? line.startsWith("diff --git ") || (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ "))
          : line.startsWith("@@ ");
        return match ? [i] : [];
      });
      const forward = input === "]" || input === "}";
      const next = forward ? marks.find((line) => line > top) : marks.reverse().find((line) => line < top);
      if (next !== undefined) setOffset(Math.min(largestOffset, next));
      return;
    }
    onAction?.(input, key);
  });
  return (
    <Panel title={title} hint={hint}>
      <Text color={colors.muted} wrap="truncate-end">
        Lines {top + 1}–{Math.min(lines.length, top + pageSize)} of {lines.length} · PgUp/PgDn · ←→ columns · [] files · {"{} hunks"}
      </Text>
      {lines.slice(top, top + pageSize).map((line, i) => {
        const style = diffLineStyle(line, colors);
        return (
          <MouseTarget key={top + i} backgroundColor={style.bg}
            onClick={/^(@@ |diff --git |--- )/.test(line) ? () => setOffset(Math.min(largestOffset, top + i)) : undefined}>
            <Text color={style.fg} wrap="truncate-end">{Array.from(line).slice(column).join("") || " "}</Text>
          </MouseTarget>
        );
      })}
      {actions && (
        <Box gap={1} flexWrap="wrap">
          {actions.map(({ label, run }) => (
            <MouseTarget key={label} onClick={run}>
              <Text color={colors.accent}>[{label}]</Text>
            </MouseTarget>
          ))}
        </Box>
      )}
    </Panel>
  );
}

export function ApprovalReview({ permission, onClose, onDecision, onAbort }: {
  permission: PendingPermission;
  onClose: () => void;
  onDecision: (allow: boolean, reason?: string) => void;
  onAbort: () => void;
}) {
  const [reason, setReason] = useState(false);
  if (reason) {
    return (
      <Panel title={`Deny ${permission.toolName} with a reason`} hint="Enter deny · Esc back">
        <InputBox
          disabled={false}
          plainText
          placeholder="Reason for the agent"
          onExit={onAbort}
          onEscape={() => setReason(false)}
          onSubmit={(text) => onDecision(false, text)}
        />
      </Panel>
    );
  }
  return (
    <DiffPage
      title={`Review ${permission.toolName}${permission.subagentLabel ? ` · ${permission.subagentLabel}` : ""}`}
      text={permission.preview ?? permission.argsSummary}
      hint="y Approve · n Deny · r Deny with reason · Esc back"
      actions={[
        { label: "Approve", run: () => onDecision(true) },
        { label: "Deny", run: () => onDecision(false) },
        { label: "Deny with reason", run: () => setReason(true) },
      ]}
      onClose={onClose}
      onAction={(input, key) => {
        if (key.ctrl && input === "c") onAbort();
        else if (!key.ctrl && !key.meta) {
          if (input === "y") onDecision(true);
          if (input === "n") onDecision(false);
          if (input === "r") setReason(true);
        }
      }}
    />
  );
}

export function TurnPreview({ entries, onClose, width }: { entries: Entry[]; onClose: () => void; width: number }) {
  const { rows } = useWindowSize();
  const viewportHeight = Math.max(1, rows - 7);
  const contentRef = useRef<DOMElement>(null);
  const { height } = useBoxMetrics(contentRef);
  const maxOffset = Math.max(0, height - viewportHeight);
  const [offset, setOffset] = useState(0);
  useInput((input, key) => {
    if (key.eventType === "release") return;
    if (key.escape || (key.ctrl && input === "c")) return onClose();
    if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) {
      const delta = (key.pageUp || key.pageDown ? viewportHeight : 1) * (key.upArrow || key.pageUp ? -1 : 1);
      setOffset((current) => Math.min(maxOffset, Math.max(0, current + delta)));
    }
  });
  return (
    <Panel title="Conversation turn" hint="↑↓ scroll · PgUp/PgDn page · Esc back">
      <TranscriptViewport
        entries={entries.filter((entry) => entry.kind !== "work")}
        active={[]}
        offset={Math.min(offset, maxOffset)}
        spinner=""
        width={Math.max(1, width - 4)}
        viewportHeight={viewportHeight}
        contentRef={contentRef}
        showFullResults
      />
    </Panel>
  );
}
