import type { ReactNode } from "react";
import { Box, Text } from "ink";
import { useTheme } from "./theme.js";
import { BUILTIN_THEMES, type ThemeColors } from "./themes.js";

const FALLBACK_COLORS: ThemeColors = BUILTIN_THEMES[0].colors;

/** Inline markdown → Ink nodes. Handles code spans, bold, italic, strikethrough, links, autolinks, escapes. */
export function parseInline(text: string, colors: ThemeColors = FALLBACK_COLORS): ReactNode[] {
  const nodes: ReactNode[] = [];
  let buf = "";
  let key = 0;
  let i = 0;

  const flush = () => {
    if (buf) {
      nodes.push(buf);
      buf = "";
    }
  };

  while (i < text.length) {
    const ch = text[i];

    if (ch === "\\" && i + 1 < text.length) {
      buf += text[i + 1];
      i += 2;
      continue;
    }

    if (ch === "`") {
      let run = 1;
      while (text[i + run] === "`") run++;
      const ticks = "`".repeat(run);
      const end = text.indexOf(ticks, i + run);
      if (end !== -1) {
        flush();
        nodes.push(
          <Text key={key++} color={colors.code} backgroundColor={colors.codeBg}>
            {text.slice(i + run, end)}
          </Text>,
        );
        i = end + run;
        continue;
      }
    }

    const boldDelim = text.startsWith("**", i) ? "**" : text.startsWith("__", i) ? "__" : null;
    if (boldDelim) {
      const end = text.indexOf(boldDelim, i + 2);
      if (end > i + 2) {
        flush();
        nodes.push(
          <Text key={key++} bold>
            {parseInline(text.slice(i + 2, end), colors)}
          </Text>,
        );
        i = end + 2;
        continue;
      }
    }

    if (text.startsWith("~~", i)) {
      const end = text.indexOf("~~", i + 2);
      if (end > i + 2) {
        flush();
        nodes.push(
          <Text key={key++} strikethrough color={colors.muted}>
            {parseInline(text.slice(i + 2, end), colors)}
          </Text>,
        );
        i = end + 2;
        continue;
      }
    }

    if (ch === "*" || ch === "_") {
      const end = text.indexOf(ch, i + 1);
      if (end > i + 1 && !(ch === "*" && text[i + 1] === "*")) {
        flush();
        nodes.push(
          <Text key={key++} italic>
            {parseInline(text.slice(i + 1, end), colors)}
          </Text>,
        );
        i = end + 1;
        continue;
      }
    }

    if (ch === "[") {
      const mid = text.indexOf("](", i + 1);
      const close = mid === -1 ? -1 : text.indexOf(")", mid + 2);
      if (mid !== -1 && close !== -1) {
        const label = text.slice(i + 1, mid);
        const url = text.slice(mid + 2, close).trim();
        flush();
        nodes.push(
          <Text key={key++} color={colors.link} underline>
            {parseInline(label, colors)}
          </Text>,
        );
        if (url && url !== label) {
          nodes.push(
            <Text key={key++} color={colors.muted}>
              {" "}
              ({url})
            </Text>,
          );
        }
        i = close + 1;
        continue;
      }
    }

    if (ch === "<") {
      const m = /^<(https?:\/\/[^>\s]+)>/.exec(text.slice(i));
      if (m) {
        flush();
        nodes.push(
          <Text key={key++} color={colors.link} underline>
            {m[1]}
          </Text>,
        );
        i += m[0].length;
        continue;
      }
    }

    buf += ch;
    i++;
  }
  flush();
  return nodes;
}

const FENCE_RE = /^```\s*([^`]*)$/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const HR_RE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;
const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?[\s:|-]+$/;

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

function isBlockStarter(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (FENCE_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line) || QUOTE_RE.test(line) || LIST_RE.test(line)) {
    return true;
  }
  // table start: this line has pipes and the next is a separator row
  return line.includes("|") && idx + 1 < lines.length && TABLE_SEP_RE.test(lines[idx + 1]) && lines[idx + 1].includes("-");
}

function InlineText({ text }: { text: string }) {
  const theme = useTheme();
  return <>{parseInline(text, theme.colors)}</>;
}

/** Block-level markdown → Ink nodes. Tolerates streaming fragments (unclosed fences, partial lines). */
export function Markdown({ text, width = 80 }: { text: string; width?: number }) {
  const theme = useTheme();
  const c = theme.colors;
  const lines = text.split("\n");
  const blocks: ReactNode[] = [];
  let key = 0;
  let i = 0;
  let prevWasList = false;

  while (i < lines.length) {
    const line = lines[i];
    const isLast = i === lines.length - 1;

    if (line.trim() === "") {
      void isLast;
      i++;
      prevWasList = false;
      continue;
    }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const lang = fence[1].trim();
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        code.push(lines[i]);
        i++;
      }
      i++; // closing fence (or EOF while streaming)
      blocks.push(
        <Box key={key++} flexDirection="column" marginTop={1} backgroundColor={c.codeBg} paddingX={1}>
          {lang && (
            <Text color={c.accent} bold>
              {lang}
            </Text>
          )}
          {code.map((lineText, j) => (
            <Text key={j} color={c.code} wrap="truncate">
              {lineText || " "}
            </Text>
          ))}
        </Box>,
      );
      prevWasList = false;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length;
      blocks.push(
        <Box key={key++} marginTop={1}>
          <Text bold color={level <= 2 ? c.heading : c.info} underline={level === 1}>
            <InlineText text={heading[2]} />
          </Text>
        </Box>,
      );
      i++;
      prevWasList = false;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push(
        <Box key={key++} marginTop={1}>
          <Text color={c.border}>{"─".repeat(Math.min(width, 60))}</Text>
        </Box>,
      );
      i++;
      prevWasList = false;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length) {
        const m = QUOTE_RE.exec(lines[i]);
        if (!m) break;
        quoted.push(m[1]);
        i++;
      }
      blocks.push(
        <Box key={key++} flexDirection="column" marginTop={1}>
          {quoted.map((q, j) => (
            <Text key={j} color={c.text}>
              <Text color={c.accent}>│ </Text>
              <InlineText text={q} />
            </Text>
          ))}
        </Box>,
      );
      prevWasList = false;
      continue;
    }

    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      TABLE_SEP_RE.test(lines[i + 1]) &&
      lines[i + 1].includes("-")
    ) {
      const header = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const widths = header.map((h, c) =>
        Math.min(30, Math.max(3, h.length, ...rows.map((r) => (r[c] ?? "").length))),
      );
      const renderRow = (cells: string[], bold = false) => (
        <Text bold={bold} color={bold ? c.heading : c.text}>
          {header.map((_, col) => (
            <Text key={col}>
              <InlineText text={(cells[col] ?? "").padEnd(widths[col])} />
              {col < header.length - 1 ? "  " : ""}
            </Text>
          ))}
        </Text>
      );
      blocks.push(
        <Box key={key++} flexDirection="column" marginTop={1}>
          {renderRow(header, true)}
          <Text color={c.border}>{"─".repeat(widths.reduce((a, b) => a + b, 0) + 2 * (widths.length - 1))}</Text>
          {rows.map((r, j) => (
            <Box key={j}>{renderRow(r)}</Box>
          ))}
        </Box>,
      );
      prevWasList = false;
      continue;
    }

    const list = LIST_RE.exec(line);
    if (list) {
      const indent = Math.floor(list[1].length / 2);
      let marker = list[2];
      let content = list[3];
      const task = /^\[( |x|X)\]\s+(.*)$/.exec(content);
      if (task && (marker === "-" || marker === "*" || marker === "+")) {
        marker = task[1] === " " ? "☐" : "☑";
        content = task[2];
      } else if (/^[-*+]$/.test(marker)) {
        marker = "•";
      }
      blocks.push(
        <Box key={key++} paddingLeft={indent * 2}>
          <Text color={c.text}>
            <Text color={marker === "☑" ? c.success : c.accent}>{marker} </Text>
            <InlineText text={content} />
          </Text>
        </Box>,
      );
      i++;
      prevWasList = true;
      continue;
    }

    if (prevWasList && /^\s{2,}\S/.test(line)) {
      blocks.push(
        <Box key={key++} paddingLeft={2}>
          <Text color={c.text}>
            <InlineText text={line.trim()} />
          </Text>
        </Box>,
      );
      i++;
      continue;
    }

    const para: string[] = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() !== "" && !isBlockStarter(lines, i)) {
      para.push(lines[i].trim());
      i++;
    }
    blocks.push(
      <Box key={key++} marginTop={1}>
        <Text color={c.text}>
          <InlineText text={para.join(" ")} />
        </Text>
      </Box>,
    );
    prevWasList = false;
  }

  return <Box flexDirection="column">{blocks}</Box>;
}
