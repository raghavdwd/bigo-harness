import { stripVTControlCharacters } from "node:util";
import { Box, renderToString, Text } from "ink";
import stringWidth from "string-width";
import { BIGO_LOGO_LINES, BIGO_LOGO_SHORT } from "./logo.js";
import type { Theme } from "./themes.js";

export function renderExitSummary(width: number, theme: Theme, sessionId?: string, task?: string): string {
  const title = stripVTControlCharacters(task ?? "").replace(/[\s\p{Cc}]+/gu, " ").trim()
    || (sessionId ? "Untitled session" : "No saved session");
  let command: string | undefined;
  if (sessionId && !/\p{Cc}/u.test(sessionId)) {
    const id = /^[\w.-]+$/.test(sessionId) ? sessionId : `'${sessionId.replace(/'/g, "'\\''")}'`;
    command = `bigo --session ${id}`;
  }
  const padding = 2;
  const contentWidth = Math.max(1, width - padding * 2);
  const continueLabel = "Continue  ";
  const wordmark = contentWidth >= BIGO_LOGO_LINES[0].length ? BIGO_LOGO_LINES : [BIGO_LOGO_SHORT];
  const { accent, info, muted, text } = theme.colors;
  return renderToString(
    <Box flexDirection="column" paddingX={padding} paddingTop={1} paddingBottom={1}>
      {wordmark.map((line, index) => (
        <Text key={index} color={index === wordmark.length - 1 && wordmark.length > 1 ? info : accent}>{line}</Text>
      ))}
      <Box marginTop={1} width={contentWidth}>
        <Text color={text} wrap="truncate-end"><Text color={muted}>Session   </Text>{title}</Text>
      </Box>
      {command && <Text color={text}><Text color={muted}>{continueLabel}</Text>{command}</Text>}
    </Box>,
    { columns: Math.max(width, command ? stringWidth(continueLabel + command) + padding * 2 : 0) },
  );
}
