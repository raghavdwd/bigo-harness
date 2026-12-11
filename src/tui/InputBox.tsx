import { useEffect, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import { useTheme } from "./theme.js";
import {
  addToHistory,
  filterSlashCommands,
  historyNext,
  historyPrevious,
  windowRange,
  type HistoryCursor,
  type SlashCommand,
} from "./state.js";

/** Simulated caret: inverse-video block, visible even on spaces/end-of-input. */
export function CursorGlyph({ char }: { char: string }) {
  const theme = useTheme();
  return (
    <Text inverse color={theme.colors.accent} bold>
      {char}
    </Text>
  );
}

export function InputBox({
  disabled,
  placeholder,
  onSubmit,
  onExit,
  onCyclePermissionMode,
  suggestionText,
  onAcceptSuggestion,
  onDismissSuggestion,
  extraSlashCommands,
}: {
  disabled: boolean;
  placeholder: string;
  onSubmit: (text: string) => void;
  onExit: () => void;
  /** Tab (Shift+Tab backwards) when no slash menu is open. */
  onCyclePermissionMode?: (dir: 1 | -1) => void;
  /** Ghost follow-up suggestion shown in the empty input; Tab accepts it. */
  suggestionText?: string | null;
  onAcceptSuggestion?: () => void;
  onDismissSuggestion?: () => void;
  /** Dynamic slash commands (e.g. user-invocable skills) merged into the menu. */
  extraSlashCommands?: SlashCommand[];
}) {
  const theme = useTheme();
  const col = theme.colors;
  const [value, setValue] = useState("");
  const [cursor, setCursor] = useState(0);
  const [history, setHistory] = useState<string[]>([]);
  const [histCursor, setHistCursor] = useState<HistoryCursor>({ index: null, draft: "" });
  const [slashIndex, setSlashIndex] = useState(0);
  const [menuDismissedFor, setMenuDismissedFor] = useState<string | null>(null);
  // Guard against duplicate Enter events (CRLF/key-repeat) submitting twice
  // before React state updates flush: reset on any non-Return key.
  const submittedRef = useRef(false);
  const [suggestionDismissedLocal, setSuggestionDismissedLocal] = useState(false);
  useEffect(() => {
    setSuggestionDismissedLocal(false);
  }, [suggestionText]);

  const commands = filterSlashCommands(value, extraSlashCommands);
  const menuOpen = !disabled && commands.length > 0 && menuDismissedFor !== value;
  const suggestionVisible = !disabled && !value && !!suggestionText && !suggestionDismissedLocal;
  const selected = Math.min(slashIndex, Math.max(0, commands.length - 1));
  const [menuStart, menuEnd] = windowRange(commands.length, selected, 8);

  const setText = (text: string, at = text.length) => {
    setValue(text);
    setCursor(at);
    setSlashIndex(0);
    setMenuDismissedFor(null);
  };

  const acceptSuggestion = () => {
    if (!suggestionText) return;
    setText(suggestionText);
    setSuggestionDismissedLocal(true);
    onAcceptSuggestion?.();
  };

  const submit = (text: string) => {
    if (submittedRef.current || !text.trim()) return;
    submittedRef.current = true;
    setHistory((h) => addToHistory(h, text));
    setHistCursor({ index: null, draft: "" });
    setText("");
    submittedRef.current = true;
    onSubmit(text);
  };

  useInput(
    (input, key) => {
      if (!key.return) submittedRef.current = false;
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
        else if (suggestionVisible) {
          setSuggestionDismissedLocal(true);
          onDismissSuggestion?.();
        }
        return;
      }

      if (key.tab) {
        if (menuOpen) {
          const cmd = commands[selected];
          const next = cmd.name === "/model" ? `${cmd.name} ` : cmd.name;
          setText(next);
        } else if (suggestionVisible && !key.shift) {
          acceptSuggestion();
        } else {
          onCyclePermissionMode?.(key.shift ? -1 : 1);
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
        if (key.shift || key.meta) return; // modified arrows scroll the transcript (App-level)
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
        if (key.shift || key.meta) return; // modified arrows scroll the transcript (App-level)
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
      if (key.leftArrow) {
        if (key.shift || key.meta) return;
        return setCursor((c) => Math.max(0, c - 1));
      }
      if (key.rightArrow) {
        if (key.shift || key.meta) return;
        if (!value && suggestionVisible) return acceptSuggestion();
        return setCursor((c) => Math.min(value.length, c + 1));
      }
      if (key.home) return setCursor(0);
      if (key.end) {
        if (!value && suggestionVisible) return acceptSuggestion();
        return setCursor(value.length);
      }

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
          {commands.slice(menuStart, menuEnd).map((cmd, j) => {
            const i = menuStart + j;
            return (
              <Box key={cmd.name} backgroundColor={i === selected ? col.selectionBg : undefined} paddingX={1}>
                <Text color={i === selected ? col.text : col.muted}>
                  {i === selected ? <Text color={col.accent}>❯ </Text> : "  "}
                  <Text bold={i === selected}>{cmd.name}</Text>{" "}
                  <Text color={col.muted}>{cmd.description}</Text>
                </Text>
              </Box>
            );
          })}
        </Box>
      )}
      <Box
        borderStyle="round"
        borderColor={disabled ? col.border : col.accent}
        paddingX={1}
      >
        <Text color={col.text}>
          <Text color={col.accent} bold>❯ </Text>
          {value ? (
            <>
              {before}
              <CursorGlyph char={cursorChar === " " ? "\u00A0" : cursorChar} />
              {after}
            </>
          ) : suggestionVisible ? (
            <>
              <CursorGlyph char={"\u00A0"} />{" "}
              <Text color={col.muted} italic>{suggestionText}</Text>{" "}
              <Text color={col.muted}>(tab to accept)</Text>
            </>
          ) : (
            <>
              <CursorGlyph char={"\u00A0"} /> <Text color={col.muted}>{placeholder}</Text>
            </>
          )}
        </Text>
      </Box>
    </Box>
  );
}
