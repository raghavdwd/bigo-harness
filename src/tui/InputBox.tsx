import { useState } from "react";
import { Box, Text, useInput } from "ink";
import { ACCENT_COLOR } from "../config/constants.js";
import {
  addToHistory,
  filterSlashCommands,
  historyNext,
  historyPrevious,
  type HistoryCursor,
} from "./state.js";

const ACCENT = ACCENT_COLOR;

export function InputBox({
  disabled,
  placeholder,
  onSubmit,
  onExit,
}: {
  disabled: boolean;
  placeholder: string;
  onSubmit: (text: string) => void;
  onExit: () => void;
}) {
  const [value, setValue] = useState("");
  const [cursor, setCursor] = useState(0);
  const [history, setHistory] = useState<string[]>([]);
  const [histCursor, setHistCursor] = useState<HistoryCursor>({ index: null, draft: "" });
  const [slashIndex, setSlashIndex] = useState(0);
  const [menuDismissedFor, setMenuDismissedFor] = useState<string | null>(null);

  const commands = filterSlashCommands(value);
  const menuOpen = !disabled && commands.length > 0 && menuDismissedFor !== value;
  const selected = Math.min(slashIndex, Math.max(0, commands.length - 1));

  const setText = (text: string, at = text.length) => {
    setValue(text);
    setCursor(at);
    setSlashIndex(0);
    setMenuDismissedFor(null);
  };

  const submit = (text: string) => {
    if (!text.trim()) return;
    setHistory((h) => addToHistory(h, text));
    setHistCursor({ index: null, draft: "" });
    setText("");
    onSubmit(text);
  };

  useInput(
    (input, key) => {
      if (key.ctrl) {
        switch (input) {
          case "c":
            onExit();
            return;
          case "d":
            if (!value) onExit();
            return;
          case "u":
            setText(value.slice(cursor));
            return;
          case "k":
            setValue(value.slice(0, cursor));
            setSlashIndex(0);
            return;
          case "a":
            setCursor(0);
            return;
          case "e":
            setCursor(value.length);
            return;
          case "w": {
            const before = value.slice(0, cursor).replace(/\s+$/, "");
            const wordStart = before.lastIndexOf(" ") + 1;
            setText(before.slice(0, wordStart) + value.slice(cursor), wordStart);
            return;
          }
          default:
            return;
        }
      }

      if (key.escape) {
        if (menuOpen) setMenuDismissedFor(value);
        return;
      }

      if (key.tab) {
        if (menuOpen) {
          const cmd = commands[selected];
          const next = cmd.name === "/model" ? `${cmd.name} ` : cmd.name;
          setText(next);
        }
        return;
      }

      if (key.return) {
        if (menuOpen) {
          const cmd = commands[selected];
          if (value !== cmd.name) {
            setText(cmd.name === "/model" ? `${cmd.name} ` : cmd.name);
            return;
          }
        }
        submit(value);
        return;
      }

      if (key.upArrow) {
        if (menuOpen) {
          setSlashIndex((i) => (i - 1 + commands.length) % commands.length);
        } else {
          const { cursor: nextCursor, value: prev } = historyPrevious(history, histCursor);
          setHistCursor(nextCursor);
          setValue(prev);
          setCursor(prev.length);
        }
        return;
      }
      if (key.downArrow) {
        if (menuOpen) {
          setSlashIndex((i) => (i + 1) % commands.length);
        } else {
          const { cursor: nextCursor, value: next } = historyNext(history, histCursor);
          setHistCursor(nextCursor);
          setValue(next);
          setCursor(next.length);
        }
        return;
      }
      if (key.leftArrow) return setCursor((c) => Math.max(0, c - 1));
      if (key.rightArrow) return setCursor((c) => Math.min(value.length, c + 1));
      if (key.home) return setCursor(0);
      if (key.end) return setCursor(value.length);

      if (key.backspace) {
        if (cursor === 0) return;
        setText(value.slice(0, cursor - 1) + value.slice(cursor), cursor - 1);
        return;
      }
      if (key.delete) {
        setText(value.slice(0, cursor) + value.slice(cursor + 1), cursor);
        return;
      }

      if (input) {
        const clean = input.replace(/[\r\n]+/g, " ");
        setText(value.slice(0, cursor) + clean + value.slice(cursor), cursor + clean.length);
        // Typing starts a fresh draft relative to history navigation.
        setHistCursor({ index: null, draft: value.slice(0, cursor) + clean + value.slice(cursor) });
      }
    },
    { isActive: !disabled },
  );

  const before = value.slice(0, cursor);
  const cursorChar = value[cursor] ?? " ";
  const after = value.slice(cursor + 1);

  return (
    <Box flexDirection="column" marginTop={1}>
      {menuOpen && (
        <Box flexDirection="column" paddingLeft={2} marginBottom={1}>
          {commands.map((c, i) => (
            <Text key={c.name} dimColor={i !== selected}>
              {i === selected ? <Text color={ACCENT}>❯ </Text> : "  "}
              <Text bold={i === selected}>{c.name}</Text>{" "}
              <Text dimColor>{c.description}</Text>
            </Text>
          ))}
        </Box>
      )}
      <Box borderStyle="round" borderColor={disabled ? "gray" : ACCENT} paddingX={1}>
        <Text>
          <Text color={ACCENT} bold>❯ </Text>
          {value ? (
            <>
              {before}
              <Text inverse>{cursorChar}</Text>
              {after}
            </>
          ) : (
            <>
              <Text inverse> </Text> <Text dimColor>{placeholder}</Text>
            </>
          )}
        </Text>
      </Box>
    </Box>
  );
}
