import { useState } from "react";
import { Box, Text, useInput } from "ink";
import { useTheme } from "./theme.js";

/** Greedy word-wrap to `width`, capped at `maxLines` (last line ellipsized). */
export function wrapText(text: string, width: number, maxLines: number): string[] {
  const w = Math.max(10, width);
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  const pushWord = (word: string) => {
    if (cur) lines.push(cur);
    cur = word;
  };
  for (let word of words) {
    while (word.length > w) {
      if (cur) {
        pushWord(word.slice(0, w - cur.length - 1));
        word = word.slice(w - cur.length);
        cur = "";
        break;
      }
      lines.push(word.slice(0, w));
      word = word.slice(w);
    }
    if (!word) continue;
    if (!cur) cur = word;
    else if (cur.length + 1 + word.length <= w) cur += ` ${word}`;
    else pushWord(word);
  }
  if (cur) lines.push(cur);
  if (lines.length <= maxLines) return lines.length ? lines : [""];
  const kept = lines.slice(0, maxLines - 1);
  const rest = lines.slice(maxLines - 1).join(" ");
  return [...kept, `${rest.slice(0, w - 1).trimEnd()}…`];
}

export interface QuestionPromptProps {
  question: string;
  options?: string[];
  optionsOnly?: boolean;
  reviewTranscript?: boolean;
  onAnswer: (answer: string) => void;
  onCancel: () => void;
  width?: number;
}

export function QuestionPrompt({ question, options = [], optionsOnly, reviewTranscript, onAnswer, onCancel, width = 100 }: QuestionPromptProps) {
  const theme = useTheme();
  const col = theme.colors;
  const [mode, setMode] = useState<"select" | "custom">(options.length ? "select" : "custom");
  const [index, setIndex] = useState(0);
  const [custom, setCustom] = useState("");

  const rows = optionsOnly && options.length ? options : [...options, "✎ Type a custom answer…"];
  const sel = Math.min(index, rows.length - 1);

  useInput((input, key) => {
    if (key.eventType === "release") return;
    if (key.ctrl && input === "c") {
      onCancel();
      return;
    }
    if (key.escape) {
      if (mode === "custom" && options.length) setMode("select");
      else onCancel();
      return;
    }

    if (mode === "custom") {
      if (key.return) {
        if (custom.trim()) onAnswer(custom.trim());
        return;
      }
      if (key.backspace || key.delete) {
        setCustom((v) => [...v].slice(0, -1).join(""));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setCustom((v) => v + input.replace(/[\r\n]+/g, " "));
      }
      return;
    }

    // select mode
    if (optionsOnly) {
      if ((key.upArrow || key.downArrow) && (key.ctrl || key.meta || key.shift)) return;
      const choice = input.toLowerCase();
      if (!key.ctrl && !key.meta && (choice === "y" || choice === "n")) {
        onAnswer(choice === "y" ? "Yes" : "No");
        return;
      }
    }
    if (key.upArrow || input === "k") {
      setIndex((sel - 1 + rows.length) % rows.length);
      return;
    }
    if (key.downArrow || input === "j") {
      setIndex((sel + 1) % rows.length);
      return;
    }
    if (key.return) {
      if (sel < options.length) onAnswer(options[sel]);
      else setMode("custom");
    }
  });

  const panelWidth = Math.max(optionsOnly ? 12 : 36, Math.min(width - 4, 80));
  const textWidth = panelWidth - 6;
  const questionLines = wrapText(question, panelWidth - 4, 4);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={col.accent} paddingX={1} width={panelWidth} marginTop={1} marginLeft={1}>
      <Text>
        <Text bold color={col.accent}>{optionsOnly ? "❯ Step limit" : "❯ Question"}</Text>
        {!optionsOnly && <Text color={col.muted}> — pick one</Text>}
      </Text>
      <Box flexDirection="column">
        {questionLines.map((l, i) => (
          <Text key={i} color={col.text}>{l}</Text>
        ))}
      </Box>
      {mode === "select" ? (
        <Box flexDirection="column" marginTop={1}>
          {rows.map((opt, i) => {
            const isSel = i === sel;
            const isCustom = i === options.length;
            const lines = wrapText(opt, textWidth, isSel ? 3 : 2);
            return (
              <Box key={i} flexDirection="column" paddingX={1}>
                {lines.map((l, li) => (
                  <Text
                    key={li}
                    color={isSel ? col.text : col.muted}
                    bold={isSel && !isCustom}
                    italic={isCustom && !isSel}
                  >
                    <Text color={col.accent}>{li === 0 && isSel ? "❯ " : "  "}</Text>
                    {l}
                  </Text>
                ))}
              </Box>
            );
          })}
        </Box>
      ) : (
        <Text color={col.text}>
          <Text color={col.accent}>❯ </Text>
          {custom || <Text color={col.muted}>type your answer…</Text>}
          <Text color={col.accent}>▌</Text>
        </Text>
      )}
      <Text color={col.muted}>
        {optionsOnly ? "Y/N choose · ↑↓ navigate · Enter select · Esc stop"
          : mode === "select" ? "↑↓ navigate · Enter select · Esc dismiss" : "Enter submit · Esc back"}
      </Text>
      {reviewTranscript && <Text color={col.muted}>PgUp/PgDn transcript · Ctrl+O tool output</Text>}
    </Box>
  );
}
