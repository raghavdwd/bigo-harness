import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { Box, Text, useInput, usePaste, useWindowSize } from "ink";
import { MAX_REQUEST_IMAGE_BYTES, MAX_REQUEST_IMAGES, type DraftImage } from "../images.js";
import { walkFiles } from "../tools/paths.js";
import { readClipboardImage } from "./clipboard.js";
import { formatFileMention, matchMentionFiles, parseFileMentions } from "./fileMentions.js";
import { ICONS } from "./icons.js";
import { useTheme } from "./theme.js";
import {
  addToHistory,
  filterSlashCommands,
  historyNext,
  historyPrevious,
  imageAttachmentLabel,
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
  onJumpToSubagents,
  interruptFeedback,
  suggestionText,
  onAcceptSuggestion,
  onDismissSuggestion,
  extraSlashCommands,
  showStartupHints,
  historyScopeKey,
  seedHistory,
  cwd,
  onFileMenuChange,
  initialDraft = "",
  recalledPrompt,
  onRecallApplied,
  onDraftChange,
  onEscape,
  plainText = false,
}: {
  disabled: boolean;
  placeholder: string;
  onSubmit: (text: string, images: readonly DraftImage[]) => string | void;
  onExit: () => void;
  onCyclePermissionMode?: () => void;
  /** Transient hint under the input (e.g. double-Esc armed); null hides it. */
  interruptFeedback?: string | null;
  /** ↓ at the newest history entry hands focus to the subagent bar below the status bar. */
  onJumpToSubagents?: () => void;
  /** Ghost follow-up suggestion shown in the empty input; Tab accepts it. */
  suggestionText?: string | null;
  onAcceptSuggestion?: () => void;
  onDismissSuggestion?: () => void;
  /** Dynamic slash commands (e.g. user-invocable skills) merged into the menu. */
  extraSlashCommands?: SlashCommand[];
  showStartupHints?: boolean;
  /** When set, up-arrow history resets and reseeds whenever this key changes (session scoping). */
  historyScopeKey?: string;
  /** History to seed on scope change (e.g. the session's own past commands). */
  seedHistory?: string[];
  cwd?: string;
  onFileMenuChange?: (open: boolean) => void;
  initialDraft?: string;
  recalledPrompt?: { text: string };
  onRecallApplied?: () => void;
  onDraftChange?: (text: string) => void;
  onEscape?: () => void;
  plainText?: boolean;
}) {
  const theme = useTheme();
  const col = theme.colors;
  const { rows } = useWindowSize();
  const [draft, setDraft] = useState(() => ({ value: initialDraft, cursor: initialDraft.length }));
  const draftRef = useRef(draft);
  const { value, cursor } = draft;
  const verticalColumn = useRef<number | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [histCursor, setHistCursor] = useState<HistoryCursor>({ index: null, draft: "" });
  useEffect(() => {
    if (historyScopeKey === undefined) return;
    setHistory(seedHistory ?? []);
    setHistCursor({ index: null, draft: draftRef.current.value });
    // Reseed only when the scope (session) changes, not on every new seed array.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyScopeKey]);
  const [slashIndex, setSlashIndex] = useState(0);
  const [menuDismissedFor, setMenuDismissedFor] = useState<string | null>(null);
  const [fileIndex, setFileIndex] = useState<{ cwd: string; paths: string[] } | null>(null);
  const [fileSelection, setFileSelection] = useState(0);
  const fileSelectionRef = useRef(0);
  const [fileMenuDismissedFor, setFileMenuDismissedFor] = useState<string | null>(null);
  const [images, setImages] = useState<DraftImage[]>([]);
  const [clipboardStatus, setClipboardStatus] = useState("");
  const [submitStatus, setSubmitStatus] = useState("");
  const pasteRef = useRef<AbortController | null>(null);
  // Guard against duplicate Enter events (CRLF/key-repeat) submitting twice
  // before React state updates flush: reset on any non-Return key.
  const submittedRef = useRef(false);
  const [suggestionDismissedLocal, setSuggestionDismissedLocal] = useState(false);
  useEffect(() => {
    setSuggestionDismissedLocal(false);
  }, [suggestionText]);
  useEffect(() => () => pasteRef.current?.abort(), [disabled]);

  const commands = plainText ? [] : filterSlashCommands(value, extraSlashCommands);
  const menuOpen = !disabled && !images.length && commands.length > 0 && menuDismissedFor !== value;
  const suggestionVisible = !disabled && !images.length && !value && !!suggestionText && !suggestionDismissedLocal;
  const selected = Math.min(slashIndex, Math.max(0, commands.length - 1));
  const [menuStart, menuEnd] = windowRange(commands.length, selected, 8);
  const lineStart = cursor > 0 ? value.lastIndexOf("\n", cursor - 1) + 1 : 0;

  const mentions = useMemo(() => cwd ? parseFileMentions(value) : [], [cwd, value]);
  const hasMentions = mentions.length > 0;
  useEffect(() => {
    if (!cwd || !hasMentions) {
      if (fileIndex) setFileIndex(null);
      return;
    }
    if (!disabled && fileIndex?.cwd !== cwd) {
      setFileIndex({ cwd, paths: walkFiles(cwd).filter((file) => !/[\x00-\x1f\x7f]/.test(file)) });
    }
  }, [cwd, disabled, fileIndex, hasMentions]);
  const files = useMemo(() => new Set(fileIndex?.cwd === cwd ? fileIndex?.paths : []), [cwd, fileIndex]);
  const activeMention = mentions.find(({ start, end }) => cursor > start && cursor <= end);
  const query = activeMention && !files.has(activeMention.path) ? activeMention.path : undefined;
  const fileMatches = useMemo(
    () => query === undefined || fileIndex?.cwd !== cwd ? [] : matchMentionFiles(fileIndex?.paths ?? [], query),
    [cwd, fileIndex, query],
  );
  const fileMenuOpen = !disabled && fileMatches.length > 0 && fileMenuDismissedFor !== value;
  const selectedFile = Math.min(fileSelection, Math.max(0, fileMatches.length - 1));
  const [fileStart, fileEnd] = windowRange(fileMatches.length, selectedFile, 5);
  const references = [...new Set(mentions.filter((mention) => mention.complete && files.has(mention.path))
    .map((mention) => formatFileMention(mention.path, mention.range)))];
  useEffect(() => {
    onFileMenuChange?.(fileMenuOpen);
  }, [fileMenuOpen, onFileMenuChange]);

  const updateDraft = (value: string, cursor: number) => {
    const changed = value !== draftRef.current.value;
    draftRef.current = { value, cursor };
    setDraft(draftRef.current);
    if (changed) onDraftChange?.(value);
  };

  const setCursor = (at: number) => updateDraft(draftRef.current.value, at);

  const selectFile = (index: number) => {
    fileSelectionRef.current = index;
    setFileSelection(index);
  };

  const setText = (text: string, at = text.length) => {
    updateDraft(text, at);
    setSlashIndex(0);
    setMenuDismissedFor(null);
    selectFile(0);
    setFileMenuDismissedFor(null);
  };

  const applyRecall = useEffectEvent((text: string) => {
    const draft = draftRef.current.value;
    setText(draft.trim() ? `${draft}\n\n${text}` : text);
    setHistCursor({ index: null, draft: "" });
    onRecallApplied?.();
  });
  useEffect(() => {
    if (recalledPrompt) applyRecall(recalledPrompt.text);
  }, [recalledPrompt]);

  const completeFileMention = () => {
    if (!activeMention) return;
    const { start, end, range } = activeMention;
    const index = Math.min(fileSelectionRef.current, fileMatches.length - 1);
    const token = formatFileMention(fileMatches[index], range);
    setText(value.slice(0, start) + token + value.slice(end), start + token.length);
  };

  const acceptSuggestion = () => {
    if (!suggestionText) return;
    setText(suggestionText);
    setSuggestionDismissedLocal(true);
    onAcceptSuggestion?.();
  };

  const submit = (text: string) => {
    if (submittedRef.current || pasteRef.current || (!text.trim() && !images.length)) return;
    const status = onSubmit(text, images);
    setSubmitStatus(status ?? "");
    if (status) return;
    submittedRef.current = true;
    if (text.trim()) setHistory((h) => addToHistory(h, text));
    setHistCursor({ index: null, draft: "" });
    setText("");
    setImages([]);
    setClipboardStatus("");
  };

  const insertText = (input: string) => {
    const { value, cursor } = draftRef.current;
    const clean = input.replace(/\r\n?/g, "\n");
    const text = value.slice(0, cursor) + clean + value.slice(cursor);
    setText(text, cursor + clean.length);
    setHistCursor({ index: null, draft: text });
    setClipboardStatus("");
  };

  const pasteImage = async () => {
    if (pasteRef.current) return;
    const draftBytes = images.reduce((total, image) => total + image.bytes.length, 0);
    if (images.length >= MAX_REQUEST_IMAGES || draftBytes >= MAX_REQUEST_IMAGE_BYTES) {
      setClipboardStatus("Draft image limit reached (8 images or 10 MiB).");
      return;
    }
    const controller = new AbortController();
    pasteRef.current = controller;
    setClipboardStatus("Reading clipboard image…");
    try {
      const image = await readClipboardImage(controller.signal);
      if (controller.signal.aborted) return;
      if (draftBytes + image.bytes.length > MAX_REQUEST_IMAGE_BYTES) {
        setClipboardStatus("Draft images would exceed the 10 MiB limit.");
        return;
      }
      setImages((draft) => [...draft, image]);
      setClipboardStatus("");
    } catch (err) {
      if (!controller.signal.aborted) setClipboardStatus((err as Error).message);
    } finally {
      if (pasteRef.current === controller) pasteRef.current = null;
    }
  };

  usePaste((text) => {
    submittedRef.current = false;
    setSubmitStatus("");
    verticalColumn.current = null;
    insertText(text);
  }, { isActive: !disabled });

  useInput(
    (input, key) => {
      if (key.eventType === "release") return;
      const { value, cursor } = draftRef.current;
      const pickingFile = fileMenuOpen && value === draft.value && cursor === draft.cursor;
      const lineStart = cursor > 0 ? value.lastIndexOf("\n", cursor - 1) + 1 : 0;
      const nextNewline = value.indexOf("\n", cursor);
      const lineEnd = nextNewline === -1 ? value.length : nextNewline;
      if (!key.return || key.shift) {
        submittedRef.current = false;
        setSubmitStatus("");
      }
      if (!key.upArrow && !key.downArrow) verticalColumn.current = null;
      if ((key.return && key.shift) || input === "\n" || (key.ctrl && input === "j")) {
        insertText("\n");
        return;
      }
      if (key.ctrl) {
        switch (input) {
          case "c":
            onExit();
            return;
          case "d":
            if (!value && !images.length) onExit();
            return;
          case "v":
            if (!plainText) void pasteImage();
            return;
          case "u":
            setText(value.slice(0, lineStart) + value.slice(cursor), lineStart);
            return;
          case "k":
            setText(value.slice(0, cursor) + value.slice(lineEnd), cursor);
            return;
          case "a":
            setCursor(lineStart);
            return;
          case "e":
            setCursor(lineEnd);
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
        if (pickingFile) {
          setFileMenuDismissedFor(value);
        } else if (pasteRef.current) {
          pasteRef.current.abort();
          pasteRef.current = null;
          setClipboardStatus("");
        } else if (images.length) {
          setImages((draft) => draft.slice(0, -1));
          setClipboardStatus("");
        } else if (clipboardStatus) setClipboardStatus("");
        else if (menuOpen) setMenuDismissedFor(value);
        else if (suggestionVisible) {
          setSuggestionDismissedLocal(true);
          onDismissSuggestion?.();
        } else onEscape?.();
        return;
      }

      if (key.tab) {
        if (key.shift) {
          onCyclePermissionMode?.();
        } else if (pickingFile) {
          completeFileMention();
        } else if (menuOpen) {
          const cmd = commands[selected];
          const next = cmd.name === "/model" ? `${cmd.name} ` : cmd.name;
          setText(next);
        } else if (suggestionVisible) {
          acceptSuggestion();
        }
        return;
      }

      if (key.return) {
        if (pasteRef.current) return;
        if (pickingFile) return completeFileMention();
        const completions = !plainText && !images.length && menuDismissedFor !== value ? filterSlashCommands(value, extraSlashCommands) : [];
        const cmd = completions[Math.min(slashIndex, completions.length - 1)];
        if (cmd) {
          if (value !== cmd.name) {
            setText(cmd.name === "/model" ? `${cmd.name} ` : cmd.name);
            return;
          }
        }
        submit(value);
        return;
      }

      if (key.upArrow || key.downArrow) {
        if (key.shift || key.meta) return; // modified arrows scroll the transcript (App-level)
        const direction = key.upArrow ? -1 : 1;
        if (pickingFile) {
          const index = Math.min(fileSelectionRef.current, fileMatches.length - 1);
          selectFile((index + direction + fileMatches.length) % fileMatches.length);
        } else if (menuOpen) {
          setSlashIndex((i) => (i + direction + commands.length) % commands.length);
        } else if ((key.upArrow && lineStart > 0) || (key.downArrow && lineEnd < value.length)) {
          verticalColumn.current ??= cursor - lineStart;
          const previousStart = lineStart > 1 ? value.lastIndexOf("\n", lineStart - 2) + 1 : 0;
          const adjacentStart = key.upArrow ? previousStart : lineEnd + 1;
          const adjacentBreak = value.indexOf("\n", adjacentStart);
          const adjacentEnd = adjacentBreak === -1 ? value.length : adjacentBreak;
          setCursor(Math.min(adjacentStart + verticalColumn.current, adjacentEnd));
        } else {
          verticalColumn.current = null;
          if (key.downArrow && histCursor.index === null && onJumpToSubagents) {
            onJumpToSubagents();
            return;
          }
          const navigate = key.upArrow ? historyPrevious : historyNext;
          const { cursor: nextCursor, value: next } = navigate(history, histCursor);
          setHistCursor(nextCursor);
          setText(next);
        }
        return;
      }
      if (key.leftArrow) {
        if (key.shift || key.meta) return;
        return setCursor(Math.max(0, cursor - 1));
      }
      if (key.rightArrow) {
        if (key.shift || key.meta) return;
        if (!value && suggestionVisible) return acceptSuggestion();
        return setCursor(Math.min(value.length, cursor + 1));
      }
      if (key.home) return setCursor(lineStart);
      if (key.end) {
        if (!value && suggestionVisible) return acceptSuggestion();
        return setCursor(lineEnd);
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

      if (input) insertText(input);
    },
    { isActive: !disabled },
  );

  const lines = value.split("\n");
  const cursorLine = value.slice(0, lineStart).split("\n").length - 1;
  const [firstLine, lastLine] = windowRange(lines.length, cursorLine, Math.max(2, Math.min(6, Math.floor(rows / 3))));
  const line = lines[cursorLine] ?? "";
  const column = cursor - lineStart;
  const cursorChar = line[column] ?? " ";

  return (
    <Box flexDirection="column" marginTop={1}>
      {fileMenuOpen && (
        <Box flexDirection="column" paddingLeft={2}>
          {fileMatches.slice(fileStart, fileEnd).map((file, index) => {
            const selected = fileStart + index === selectedFile;
            return (
              <Box key={file} backgroundColor={selected ? col.selectionBg : undefined} paddingX={1}>
                <Text bold={selected} color={selected ? col.text : col.muted} wrap="truncate-middle">
                  {selected ? `${ICONS.prompt} ` : "  "}{file}
                </Text>
              </Box>
            );
          })}
          <Text color={col.muted} wrap="truncate-end">↑↓ select · Tab/Enter insert · Esc close</Text>
        </Box>
      )}
      {menuOpen && (
        <Box flexDirection="column" paddingLeft={2} marginBottom={1}>
          {commands.slice(menuStart, menuEnd).map((cmd, j) => {
            const i = menuStart + j;
            return (
              <Box key={cmd.name} backgroundColor={i === selected ? col.selectionBg : undefined} paddingX={1}>
                <Text color={i === selected ? col.text : col.muted}>
                  {i === selected ? <Text color={col.accent} aria-label="Selected">{ICONS.prompt} </Text> : "  "}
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
        flexDirection="column"
      >
          {value ? (
            <>
              {firstLine > 0 && <Text color={col.muted}>↑ {firstLine} more</Text>}
              {lines.slice(firstLine, lastLine).map((text, index) => {
                const row = firstLine + index;
                return (
                  <Text key={row} color={col.text}>
                    <Text color={col.accent} bold aria-hidden>{row === 0 ? `${ICONS.prompt} ` : "  "}</Text>
                    {row === cursorLine ? (
                      <>
                        {line.slice(0, column)}
                        <CursorGlyph char={cursorChar === " " ? "\u00A0" : cursorChar} />
                        {line.slice(column + 1)}
                      </>
                    ) : text}
                  </Text>
                );
              })}
              {lastLine < lines.length && <Text color={col.muted}>↓ {lines.length - lastLine} more</Text>}
            </>
          ) : (
            <Text color={col.text}>
              <Text color={col.accent} bold aria-hidden>{ICONS.prompt} </Text>
              <CursorGlyph char={"\u00A0"} />
              {suggestionVisible ? (
                <Text color={col.muted}> <Text italic>{suggestionText}</Text> (tab to accept)</Text>
              ) : !images.length && <Text color={col.muted}> {placeholder}</Text>}
            </Text>
          )}
          {(images.length > 0 || clipboardStatus) && (
            <Text color={col.muted}>
              {images.length > 0 && (
                <><Text aria-hidden>{ICONS.attachment} </Text>{imageAttachmentLabel(images.length)}</>
              )}
              {images.length > 0 && clipboardStatus ? " " : ""}{clipboardStatus}
            </Text>
          )}
      </Box>
      {references.length > 0 && (
        <Box paddingX={1}>
          <Text color={col.muted} wrap="truncate-end">Files · {references.join(" · ")}</Text>
        </Box>
      )}
      {submitStatus && (
        <Box paddingX={1}>
          <Text color={col.warning} wrap="truncate-end">{submitStatus}</Text>
        </Box>
      )}
      {interruptFeedback && (
        <Box paddingX={1}>
          <Text color={col.warning} wrap="truncate-end">{interruptFeedback}</Text>
        </Box>
      )}
      {showStartupHints && !disabled && !value && !images.length && !clipboardStatus && !suggestionVisible && (
        <Box paddingX={1}>
          <Text color={col.muted} wrap="truncate-end">
            <Text color={col.text}>/</Text> commands{"   "}
            {cwd && <><Text color={col.text}>@</Text> files{"   "}</>}
            <Text color={col.text}>/help</Text> shortcuts
          </Text>
        </Box>
      )}
    </Box>
  );
}
