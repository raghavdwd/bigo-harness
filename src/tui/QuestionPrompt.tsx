import { useState } from "react";
import { Box, Text, useInput } from "ink";
import { useTheme } from "./theme.js";

export interface QuestionPromptProps {
  question: string;
  options?: string[];
  onAnswer: (answer: string) => void;
  onCancel: () => void;
  width?: number;
}

export function QuestionPrompt({ question, options = [], onAnswer, onCancel, width = 100 }: QuestionPromptProps) {
  const theme = useTheme();
  const col = theme.colors;
  const [mode, setMode] = useState<"select" | "custom">(options.length ? "select" : "custom");
  const [index, setIndex] = useState(0);
  const [custom, setCustom] = useState("");

  const rows = [...options, "✎ Type a custom answer…"];
  const sel = Math.min(index, rows.length - 1);

  useInput((input, key) => {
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

  const panelWidth = Math.max(40, Math.min(width - 2, 92));

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={col.accent} paddingX={1} width={panelWidth} marginTop={1}>
      <Text bold color={col.accent}>❯ Question for you</Text>
      <Text color={col.text} bold>{question}</Text>
      {mode === "select" ? (
        <Box flexDirection="column">
          {rows.map((opt, i) => (
            <Box key={i} backgroundColor={i === sel ? col.selectionBg : undefined} paddingX={1}>
              <Text color={col.text}>
                <Text color={col.accent}>{i === sel ? "❯ " : "  "}</Text>
                <Text bold={i === sel}>{opt}</Text>
              </Text>
            </Box>
          ))}
        </Box>
      ) : (
        <Text color={col.text}>
          <Text color={col.accent}>❯ </Text>
          {custom || <Text color={col.muted}>type your answer…</Text>}
          <Text color={col.accent}>▌</Text>
        </Text>
      )}
      <Text color={col.muted}>
        {mode === "select" ? "↑↓ navigate · Enter select · Esc dismiss" : "Enter submit · Esc back"}
      </Text>
    </Box>
  );
}
