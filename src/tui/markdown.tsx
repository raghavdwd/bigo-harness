import { isValidElement, type ReactNode } from "react";
import { Box, Text } from "ink";
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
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
const TABLE_DIVIDER_RE = /^:?-+:?$/;
const TABLE_COLUMN_GAP = 3;
const MIN_TABLE_COLUMN_WIDTH = 14;

function splitTableRow(line: string): string[] | undefined {
  const row = line.trim();
  const cells: string[] = [];
  let start = 0;
  let ticks = 0;
  for (const token of row.matchAll(/\\.|`+|\|/g)) {
    const [value] = token;
    if (value.startsWith("`")) {
      if (ticks === 0) ticks = value.length;
      else if (ticks === value.length) ticks = 0;
    } else if (value === "|" && ticks === 0) {
      if (token.index > 0) cells.push(row.slice(start, token.index));
      start = token.index + 1;
    }
  }
  if (start === 0) return undefined;
  if (start < row.length) cells.push(row.slice(start));
  return cells.map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function startsTextBlock(line: string): boolean {
  return FENCE_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line) || QUOTE_RE.test(line) || LIST_RE.test(line);
}

function readTableHeader(lines: string[], index: number) {
  if (index + 1 >= lines.length || !lines[index].includes("|") || startsTextBlock(lines[index])) return;
  const header = splitTableRow(lines[index]);
  const divider = splitTableRow(lines[index + 1]);
  if (!header?.length || divider?.length !== header.length || !divider.every((cell) => TABLE_DIVIDER_RE.test(cell))) return;
  return { header, divider };
}

export function readMarkdownTable(lines: string[], index: number) {
  const heading = readTableHeader(lines, index);
  if (!heading) return;
  const rows: string[][] = [];
  let next = index + 2;
  while (next < lines.length && !startsTextBlock(lines[next])) {
    if (readTableHeader(lines, next)) break;
    const row = splitTableRow(lines[next]);
    if (!row) break;
    rows.push(row);
    next++;
  }
  return { ...heading, rows, next };
}

type MarkdownTableData = NonNullable<ReturnType<typeof readMarkdownTable>>;

function visibleText(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(visibleText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return visibleText(node.props.children);
  return "";
}

function tableColumnWidths(natural: number[], width: number): number[] | undefined {
  const available = width - TABLE_COLUMN_GAP * (natural.length - 1);
  const widths = natural.map((cell) => Math.min(MIN_TABLE_COLUMN_WIDTH, cell));
  let remaining = available - widths.reduce((total, cell) => total + cell, 0);
  if (remaining < 0) return undefined;

  while (remaining > 0) {
    let shortest = -1;
    for (const [index, size] of widths.entries()) {
      if (size < natural[index] && (shortest === -1 || size < widths[shortest])) shortest = index;
    }
    if (shortest === -1) break;
    widths[shortest]++;
    remaining--;
  }
  return widths;
}

function tableLayout(table: MarkdownTableData, width: number, colors: ThemeColors) {
  const cells = [table.header, ...table.rows].map((row) => table.header.map((_, index) => {
    const nodes = parseInline(row[index] ?? "", colors);
    return { nodes, text: visibleText(nodes) };
  }));
  const natural = table.header.map((_, index) => cells.reduce(
    (maximum, row) => Math.max(maximum, stringWidth(row[index].text)), 1,
  ));
  const widths = tableColumnWidths(natural, width);
  const heights = widths && cells.map((row) => Math.max(...row.map((cell, index) => tableTextHeight(cell.text, widths[index]))));
  return { header: cells[0], rows: cells.slice(1), widths, heights };
}

function tableTextHeight(text: string, width: number): number {
  return wrapAnsi(text, Math.max(1, width), { trim: false, hard: true }).split("\n").length;
}

function gapBeforeRow(heights: number[], row: number): number {
  return row > 0 && (heights[row] > 1 || heights[row + 1] > 1) ? 1 : 0;
}

export function estimateMarkdownTableLines(table: MarkdownTableData, width: number, marginTop = 1): number {
  const layout = tableLayout(table, width, FALLBACK_COLORS);
  const { heights } = layout;
  if (heights) {
    return 1 + marginTop + heights.reduce((sum, rows, index) => sum + rows + (index ? gapBeforeRow(heights, index - 1) : 0), 0);
  }
  const labels = layout.header.map((cell, index) => tableTextHeight(cell.text || `Column ${index + 1}`, width));
  if (!layout.rows.length) return marginTop + labels.reduce((sum, rows) => sum + rows, 0);
  return layout.rows.reduce((sum, row) => sum + row.reduce(
    (height, cell, index) => height + labels[index] + tableTextHeight(cell.text, width), 0,
  ), marginTop + layout.rows.length - 1);
}

function MarkdownTable({ table, width, colors, marginTop }: {
  table: MarkdownTableData; width: number; colors: ThemeColors; marginTop: number;
}) {
  const { header, rows, widths, heights } = tableLayout(table, width, colors);
  if (!widths || !heights) {
    return (
      <Box flexDirection="column" marginTop={marginTop} width={width}>
        {(rows.length ? rows : [undefined]).map((row, rowIndex) => (
          <Box key={rowIndex} flexDirection="column" marginTop={rowIndex > 0 ? 1 : 0}>
            {header.map((cell, index) => (
              <Box key={index} flexDirection="column">
                <Text bold color={colors.heading}>{cell.text ? cell.nodes : `Column ${index + 1}`}</Text>
                {row && <Text color={colors.text}>{row[index].text ? row[index].nodes : " "}</Text>}
              </Box>
            ))}
          </Box>
        ))}
      </Box>
    );
  }

  const renderRow = (cells: typeof header, bold: boolean) => (
    <Box columnGap={1}>
      {cells.map((cell, index) => {
        const separated = index > 0;
        const format = table.divider[index];
        const align = format.endsWith(":") ? (format.startsWith(":") ? "center" : "flex-end") : "flex-start";
        return (
          <Box
            key={index}
            width={widths[index] + (separated ? 2 : 0)}
            flexShrink={0}
            flexDirection="column"
            alignItems={align}
            borderStyle={separated ? "single" : undefined}
            borderLeft={separated}
            borderLeftColor={colors.border}
            borderRight={false}
            borderTop={false}
            borderBottom={false}
            paddingLeft={separated ? 1 : 0}
          >
            <Text bold={bold} color={bold ? colors.heading : colors.text}>{cell.text ? cell.nodes : " "}</Text>
          </Box>
        );
      })}
    </Box>
  );
  return (
    <Box flexDirection="column" marginTop={marginTop}>
      {renderRow(header, true)}
      <Text color={colors.border}>{widths.map((cell) => "─".repeat(cell)).join("─┼─")}</Text>
      {rows.map((row, index) => (
        <Box key={index} marginTop={gapBeforeRow(heights, index)}>{renderRow(row, false)}</Box>
      ))}
    </Box>
  );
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

    if (line.trim() === "") {
      i++;
      prevWasList = false;
      continue;
    }
    const marginTop = blocks.length ? 1 : 0;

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
        <Box key={key++} flexDirection="column" marginTop={marginTop} backgroundColor={c.codeBg} paddingX={1}>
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
        <Box key={key++} marginTop={marginTop}>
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
        <Box key={key++} marginTop={marginTop}>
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
        <Box key={key++} flexDirection="column" marginTop={marginTop}>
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

    const table = readMarkdownTable(lines, i);
    if (table) {
      blocks.push(<MarkdownTable key={key++} table={table} width={width} colors={c} marginTop={marginTop} />);
      i = table.next;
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
    while (i < lines.length && lines[i].trim() !== "" && !startsTextBlock(lines[i]) && !readTableHeader(lines, i)) {
      para.push(lines[i].trim());
      i++;
    }
    blocks.push(
      <Box key={key++} marginTop={marginTop}>
        <Text color={c.text}>
          <InlineText text={para.join(" ")} />
        </Text>
      </Box>,
    );
    prevWasList = false;
  }

  return <Box flexDirection="column">{blocks}</Box>;
}
