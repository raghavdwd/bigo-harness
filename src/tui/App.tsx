import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Box, renderToString, Text, useApp, useBoxMetrics, useInput, useWindowSize, type DOMElement } from "ink";
import { addUsage, readContextWindow, type ModelInfo, type Provider } from "../agent/types.js";
import type { DraftImage } from "../images.js";
import { loadSelection, saveSelection } from "../config/userConfig.js";
import { saveCredential } from "../config/credentials.js";
import { getProviderDef, listProviderStatuses, type ProviderDef, type ProviderStatus } from "../providers/registry.js";
import { nextThinkingLevel, parseThinkingLevel, THINKING_LEVELS, type ThinkingLevel } from "../thinking.js";
import { listSessionsForProject, SessionStore, type SessionInfo } from "../session.js";
import { clearScratch, formatScratchList, listScratch } from "../scratch.js";
import { CheckpointStore, type CheckpointMeta } from "../checkpoint.js";
import { previewRewind, RewindPreviewChangedError, rewindTo, type RewindPreview } from "../rewind.js";
import { formatTodos } from "../todo.js";
import { buildInitTask, getInitFilePath, hasInitFile } from "../init.js";
import {
  loadBashAllowlist,
  nextPermissionMode,
  parsePermissionMode,
  PERMISSION_MODES,
  removeBashAllowRule,
  type PermissionMode,
} from "../permissions.js";
import { TOOLS } from "../tools/registry.js";
import { isOutside } from "../tools/paths.js";
import { ApiKeyPrompt } from "./ApiKeyPrompt.js";
import { renderExitSummary } from "./ExitSummary.js";
import { InputBox } from "./InputBox.js";
import { ICONS } from "./icons.js";
import { ModelPicker } from "./ModelPicker.js";
import { StatusBar, SPINNER_FRAMES } from "./StatusBar.js";
import { TodoPanel } from "./TodoPanel.js";
import { ThemeProvider } from "./theme.js";
import { getTheme, listThemes, type Theme } from "./themes.js";
import { PermissionsPicker } from "./PermissionsPicker.js";
import { QuestionPrompt } from "./QuestionPrompt.js";
import { EntryView, isExpandableEntry, PermissionPrompt, Transcript, TranscriptViewport } from "./Transcript.js";
import { locateTranscriptMatch, MatchExcerpt, TranscriptSearch, type TranscriptMatch } from "./TranscriptSearch.js";
import { hitTest, terminalBounds, useTranscriptMouse } from "./mouse.js";
import { dispatchMouseClick, MouseTargetContext, type MouseTargets } from "./MouseTarget.js";
import { PinnedView, type Pin } from "./PinnedView.js";
import { SessionPicker } from "./SessionPicker.js";
import { SkillsPicker } from "./SkillsPicker.js";
import { ThemePicker } from "./ThemePicker.js";
import { buildSkillInvocationTask, loadSkills, type SkillDef } from "../skills/registry.js";
import { loadEpisodes } from "../learning/episodes.js";
import { suggestModelForProvider } from "../learning/routing.js";
import { buildLearnSkillTask, buildRefineSkillTask } from "../learning/distill.js";
import {
  clearMemory,
  forgetMemory,
  loadMemoryIndex,
  saveLessons,
} from "../learning/memory.js";
import {
  createInitialState,
  entriesFromMessages,
  formatMaxSteps,
  formatUsageReport,
  parseMaxStepsArg,
  requestKey,
  seedHistoryFromMessages,
  SLASH_COMMANDS,
  tuiReducer,
  type Entry,
} from "./state.js";
import { formatMcpServerDetail, formatMcpServers, type McpManager } from "../mcp/manager.js";
import type { BackgroundTaskInfo, BackgroundTaskManager } from "../tools/background.js";
import { BackgroundBar } from "./BackgroundBar.js";
import { SubagentBar } from "./SubagentBar.js";
import type { SubagentTaskSnapshot } from "../subagents/manager.js";
import { useAgentRun } from "./useAgent.js";
import { ActionMenu, ApprovalReview, DiffPage, Panel, TurnPreview } from "./Panels.js";
import { writeClipboardText } from "./clipboard.js";
import { conversationTurns, copyChoices, entryCopyText, replyCopyChoices, type ConversationTurn } from "./conversationActions.js";
import { parseFileMentions } from "./fileMentions.js";
import { openWorkspaceFile, workspaceChanges, type WorkspaceChange } from "./workspaceChanges.js";
import { RewindPanel, type RewindPanelState } from "./RewindPanel.js";

export interface AppProps {
  getProvider: (providerId: string) => Provider;
  refreshProvider?: (providerId: string) => void;
  providerStatuses: ProviderStatus[];
  initialProviderId: string;
  initialTheme: Theme;
  cwd: string;
  buildPrompt: (customInstructions?: string, permissionMode?: PermissionMode, memorySnapshot?: string) => string;
  initialCustomInstructions?: string;
  session: SessionStore;
  initialEntries?: Entry[];
  initialModel: string;
  initialPermissionMode: PermissionMode;
  initialThinkingLevel?: ThinkingLevel;
  onThinkingLevelChange?: (level: ThinkingLevel) => void;
  alternateScreen: boolean;
  maxSteps: number;
  maxCostUsd?: number;
  suggestionsEnabled?: boolean;
  learningEnabled?: boolean;
  resumed: boolean;
  mcpManager?: McpManager;
  backgroundTasks?: BackgroundTaskManager;
}

const ESCAPE_ARM_MS = 1500;

const HELP = `BigO help

Keyboard shortcuts
  Enter · Send or queue         Shift+Enter or Ctrl+J · New line
  ↑/↓ · Move or browse history  Tab · Complete or accept a suggestion
  Ctrl+F · Find in transcript   Ctrl+O · Expand or collapse turn activity
  Ctrl+V · Attach image         Esc · Close / remove image; 2×Esc stops run
  Shift+Tab · Permissions       Ctrl+C · Interrupt or exit
  Ctrl+D · Exit an empty prompt  Ctrl+B · Move running bash to background
  Ctrl+T · Cycle thinking level (off → low → medium → high)
  Ctrl+R · Switch sessions and keep your draft
  Ctrl+G · Focus transcript     Ctrl+P · Show or hide pinned preview
  @ · Find project files        @path:40-85 · Reference lines

Commands
  Session                   /new · /sessions · /session · /usage · /scratch · /mouse · /mcp · /rewind [n] · /undo · /clear · /exit
  Model and settings        /providers · /provider · /model · /context · /permissions · /theme · /thinking [level]
  Project                   /init · /instructions · /tools · /tasks · /skills · /changes
  Conversation              /queue · /copy · /turns · /pin
  Memory and skills         /remember · /memory · /learning · /learn

Type / to browse commands and their descriptions.`;

export function App(props: AppProps) {
  const { exit, suspendTerminal } = useApp();
  const { columns, rows: height } = useWindowSize();
  const gutter = columns >= 100 ? 2 : columns >= 40 ? 1 : 0;
  const width = columns - gutter * 2;
  const project = path.basename(props.cwd) || props.cwd;

  const [model, setModel] = useState(props.initialModel);
  const modelRef = useRef(model);
  modelRef.current = model;

  const [catalog, setCatalog] = useState<{ providerId: string; models: ModelInfo[] }>();
  const [contextWindows, setContextWindows] = useState(() => loadSelection().contextWindows ?? {});
  const contextLengthRef = useRef<number | undefined>(undefined);
  const lastPromptTokensRef = useRef<number | undefined>(undefined);

  const [providerId, setProviderId] = useState(props.initialProviderId);
  const providerRef = useRef(providerId);
  providerRef.current = providerId;

  const [customInstructions, setCustomInstructions] = useState(props.initialCustomInstructions);
  const customInstructionsRef = useRef(customInstructions);
  customInstructionsRef.current = customInstructions;

  const [pickerOpen, setPickerOpen] = useState(false);
  const [routingHint, setRoutingHint] = useState<{ providerId: string; model: string } | null>(null);
  const [theme, setTheme] = useState(props.initialTheme);
  const [themePickerOpen, setThemePickerOpen] = useState(false);
  const [themeList, setThemeList] = useState<Theme[]>([]);
  const [providerStatuses, setProviderStatuses] = useState(props.providerStatuses);
  const [apiKeyDef, setApiKeyDef] = useState<ProviderDef | null>(null);
  const [sessionPickerOpen, setSessionPickerOpen] = useState(false);
  const [skillsPickerOpen, setSkillsPickerOpen] = useState(false);
  const [skillList, setSkillList] = useState<SkillDef[]>([]);
  const [permissionsPickerOpen, setPermissionsPickerOpen] = useState(false);
  const [permissionMode, setPermissionMode] = useState(props.initialPermissionMode);
  const permissionModeRef = useRef(permissionMode);
  permissionModeRef.current = permissionMode;
  const [maxSteps, setMaxSteps] = useState(props.maxSteps);
  const maxStepsRef = useRef(maxSteps);
  maxStepsRef.current = maxSteps;
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>(props.initialThinkingLevel ?? "off");
  const thinkingLevelRef = useRef(thinkingLevel);
  thinkingLevelRef.current = thinkingLevel;
  const [sessionList, setSessionList] = useState<SessionInfo[]>([]);
  const [activeSession, setActiveSession] = useState(props.session);
  const [rewindVersion, setRewindVersion] = useState(0);
  const initialDraft = useMemo(() => activeSession.loadDraft(), [activeSession]);
  const sessionSeedHistory = useMemo(
    () => seedHistoryFromMessages(activeSession.loadContextMessages()),
    [activeSession, rewindVersion],
  );
  const [showFullResults, setShowFullResults] = useState(false);
  const [mouseEnabled, setMouseEnabled] = useState(true);
  const [bgTasks, setBgTasks] = useState<BackgroundTaskInfo[]>(() =>
    (props.backgroundTasks?.list() ?? []).filter((t) => t.backgrounded),
  );
  const [subagents, setSubagents] = useState<SubagentTaskSnapshot[]>([]);
  const [subagentBarFocused, setSubagentBarFocused] = useState(false);
  const [selectedSubagentId, setSelectedSubagentId] = useState<string | null>(null);
  const [openedSubagentId, setOpenedSubagentId] = useState<string | null>(null);
  const [fgBashRunning, setFgBashRunning] = useState(false);
  const announcedBgRef = useRef(new Set<string>());
  const [escapeArmed, setEscapeArmed] = useState(false);
  const escapeArmedRef = useRef(false);
  const escapeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearEscapeArm = useCallback(() => {
    if (escapeTimerRef.current) {
      clearTimeout(escapeTimerRef.current);
      escapeTimerRef.current = null;
    }
    if (!escapeArmedRef.current) return;
    escapeArmedRef.current = false;
    setEscapeArmed(false);
  }, []);
  useEffect(() => () => { if (escapeTimerRef.current) clearTimeout(escapeTimerRef.current); }, []);
  const [learningEnabled, setLearningEnabled] = useState(props.learningEnabled ?? true);
  const [scrollTopLine, setScrollTopLine] = useState<number | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [panel, setPanel] = useState<"changes" | "queue" | "copy" | "turns" | "pin" | "rewind" | null>(null);
  const [rewindPanel, setRewindPanel] = useState<RewindPanelState>({ checkpoints: [] });
  const [selectionId, setSelectionId] = useState<number>();
  const [expandedEntryId, setExpandedEntryId] = useState<number>();
  const [recalledPrompt, setRecalledPrompt] = useState<{ text: string; sessionId: string }>();
  const [focusedReply, setFocusedReply] = useState<string>();
  const [pin, setPin] = useState<Pin>();
  const [pinVisible, setPinVisible] = useState(false);
  const [pinOffset, setPinOffset] = useState<number>();
  const pinRef = useRef<DOMElement>(null);
  const mouseTargets = useRef<MouseTargets>(new Map());
  const entryNodes = useRef(new Map<number, DOMElement>());
  const [approvalReviewId, setApprovalReviewId] = useState<number>();
  const [changeReport, setChangeReport] = useState<{ label: string; files: WorkspaceChange[] }>({ label: "", files: [] });
  const [openChange, setOpenChange] = useState<string>();
  const [queueEdit, setQueueEdit] = useState<{ index: number; snapshot: readonly string[]; draft: string }>();
  const [viewedTurn, setViewedTurn] = useState<ConversationTurn>();
  const [panelNotice, setPanelNotice] = useState("");
  const editorOpen = useRef(false);
  const [openedMatch, setOpenedMatch] = useState<{ entry: Entry; match: TranscriptMatch; offset: number; rows: number } | null>(null);
  const [expandedWorkId, setExpandedWorkId] = useState<number>();
  const [workJumpId, setWorkJumpId] = useState<number>();
  const focusedEntryRef = useRef<DOMElement>(null);
  const viewportRef = useRef<DOMElement>(null);
  const contentRef = useRef<DOMElement>(null);
  const controlsRef = useRef<DOMElement>(null);
  const { height: viewportHeight } = useBoxMetrics(viewportRef);
  const { height: contentHeight } = useBoxMetrics(contentRef);
  const { height: controlsHeight } = useBoxMetrics(controlsRef);
  const [skillCommands] = useState(() => [
    ...loadSkills(props.cwd)
      .filter((s) => s.userInvocable)
      .map((s) => ({ name: `/${s.name}`, description: s.description.slice(0, 80) })),
    ...(props.mcpManager?.promptCommands().map((p) => ({
      name: `/${p.command}`,
      description: (p.prompt.description ?? `MCP prompt from ${p.server}`).slice(0, 80),
    })) ?? []),
  ]);

  const [state, dispatch] = useReducer(tuiReducer, undefined, () => ({
    ...createInitialStateWithWelcome(project, props.resumed, props.initialEntries ?? []),
    usage: props.session.loadUsage(),
  }));
  const transcriptEntries = useMemo(() => [...state.entries, ...state.active], [state.entries, state.active]);
  const selectable = useMemo(() => transcriptEntries.filter((entry) => entry.kind !== "system" && entry.kind !== "welcome"), [transcriptEntries]);
  const selectedEntry = selectable.find((entry) => entry.id === selectionId);
  const pinnedSideBySide = Boolean(pin && pinVisible && props.alternateScreen && width >= 100);
  const pinWidth = pinnedSideBySide ? Math.floor(width * 0.36) : width;
  const transcriptWidth = pinnedSideBySide ? width - pinWidth - 1 : width;
  const pinRows = pinnedSideBySide ? Math.max(1, height - 12) : Math.max(1, Math.min(6, height - 12));
  const pinnedTask = pin?.kind === "log" ? props.backgroundTasks?.get(pin.id) : undefined;
  const pinText = pin && pin.kind !== "log" ? pin.text : pinnedTask?.output || "(Waiting for output)";
  const pinLines = useMemo(() => stripVTControlCharacters(pinText).replace(/[\r\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").split("\n"), [pinText]);
  const pinMaxOffset = Math.max(0, pinLines.length - pinRows);
  const pinTop = Math.min(pinOffset ?? (pin?.kind === "log" ? pinMaxOffset : 0), pinMaxOffset);

  // The double-Esc arm never outlives the turn it was pressed in.
  useEffect(() => { if (!state.running) clearEscapeArm(); }, [state.running, clearEscapeArm]);
  const [tick, setTick] = useState(0);

  const applyThinkingLevel = (level: ThinkingLevel) => {
    setThinkingLevel(level);
    props.onThinkingLevelChange?.(level);
    const style = getProviderDef(providerRef.current)?.reasoningStyle;
    dispatch({
      type: "system",
      text:
        !style || style === "none"
          ? `Thinking level: ${level} (saved; provider ${providerRef.current} does not accept thinking levels, nothing will be sent)`
          : `Thinking level: ${level}`,
    });
  };

  useEffect(() => {
    const manager = props.backgroundTasks;
    if (!manager) return;
    const sync = () => {
      const all = manager.list();
      setFgBashRunning(all.some((t) => t.status === "running" && !t.backgrounded));
      const bg = all.filter((t) => t.backgrounded);
      setBgTasks(bg);
      for (const t of bg) {
        if (t.status !== "running" && !announcedBgRef.current.has(t.id)) {
          announcedBgRef.current.add(t.id);
          const detail = t.signal ? `killed (${t.signal})` : `exit ${t.exitCode ?? "?"}`;
          dispatch({
            type: "system",
            text: `${t.status === "done" ? ICONS.done : ICONS.error} ${ICONS.shell} ${t.id} ${t.status}: ${detail} — ${t.command}`,
          });
        }
      }
    };
    sync();
    return manager.subscribe(sync);
  }, [props.backgroundTasks]);

  useEffect(() => {
    if (!state.running && !state.compacting && !bgTasks.some((t) => t.status === "running") && !subagents.some((t) => t.status === "running") && !subagentBarFocused && !pickerOpen && !themePickerOpen && !sessionPickerOpen && !permissionsPickerOpen && !skillsPickerOpen) return;
    const id = setInterval(() => setTick((t) => t + 1), 100);
    return () => clearInterval(id);
  }, [state.running, state.compacting, bgTasks, subagents, subagentBarFocused, pickerOpen, themePickerOpen, sessionPickerOpen, permissionsPickerOpen, skillsPickerOpen]);

  const loadModels = useCallback(
    async (id: string): Promise<ModelInfo[]> => {
      const provider = props.getProvider(id);
      const def = providerStatuses.find((s) => s.def.id === id)?.def;
      const fallback = (): ModelInfo[] => (def?.staticModels ?? []).map((m) => ({ id: m }));
      if (!provider.listModels) return fallback();
      try {
        return await provider.listModels();
      } catch (err) {
        if (fallback().length) return fallback();
        throw err;
      }
    },
    [props.getProvider, providerStatuses],
  );

  const openModelPicker = () => {
    const suggested = suggestModelForProvider(loadEpisodes(props.cwd), providerRef.current);
    setRoutingHint(suggested ? { providerId: providerRef.current, model: suggested } : null);
    setPickerOpen(true);
  };

  const applySelection = (nextProviderId: string, nextModel: string) => {
    setProviderId(nextProviderId);
    setModel(nextModel);
    saveSelection({ providerId: nextProviderId, model: nextModel });
    setPickerOpen(false);
    dispatch({ type: "system", text: `Model set to ${nextProviderId} · ${nextModel}` });
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const models = await loadModels(providerId);
        if (!cancelled) setCatalog({ providerId, models });
      } catch {
        if (!cancelled) setCatalog({ providerId, models: [] });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [providerId, loadModels]);

  const selectionKey = requestKey(providerId, model);
  const request = state.recentRequest?.selection === selectionKey
    ? state.recentRequest.metrics
    : state.requests[selectionKey];
  const reasoningStyle = getProviderDef(providerId)?.reasoningStyle;
  const displayModel = request?.model ?? model;
  const contextOverride = contextWindows[requestKey(providerId, displayModel)];
  const contextLength = contextOverride ?? (catalog?.providerId === providerId
    ? catalog.models.find((m) => m.id === displayModel)?.contextLength
    : undefined);
  contextLengthRef.current = contextLength;
  lastPromptTokensRef.current = !request?.estimated && request?.promptTokens && request.promptTokens > 0 ? request.promptTokens : undefined;

  const setProviderOnly = (id: string): boolean => {
    const status = providerStatuses.find((s) => s.def.id === id);
    if (!status) {
      dispatch({
        type: "system",
        text: `Unknown provider: ${id}. Available: ${providerStatuses.map((s) => s.def.id).join(", ")}`,
      });
      return false;
    }
    const nextModel = status.def.defaultModel ?? status.def.staticModels[0] ?? modelRef.current;
    applySelection(id, nextModel);
    return true;
  };

  const applyPermissionMode = (mode: PermissionMode, opts?: { announce?: boolean }) => {
    setPermissionMode(mode);
    permissionModeRef.current = mode;
    if (mode !== "yolo") saveSelection({ permissionMode: mode });
    if (opts?.announce === false) return;
    const text =
      mode === "yolo"
        ? "⚠ YOLO permission mode: everything runs without prompts (session only)."
        : mode === "plan"
          ? "Plan mode: writes and shell commands will be denied (read-only)."
          : mode === "accept-edits"
            ? "Permission mode: accept-edits (writes auto-approved, shell still prompts)."
            : "Permission mode: ask before writes/shell.";
    dispatch({ type: "system", text });
  };

  const cyclePermissionMode = () => {
    const next = nextPermissionMode(permissionModeRef.current, -1);
    applyPermissionMode(next, { announce: next === "yolo" });
  };

  const handleSaveApiKey = (key: string) => {
    if (!apiKeyDef) return;
    const def = apiKeyDef;
    saveCredential(def.id, key);
    props.refreshProvider?.(def.id);
    setProviderStatuses(listProviderStatuses());
    setApiKeyDef(null);
    setPickerOpen(false);
    if (def.id !== providerRef.current) setProviderOnly(def.id);
    dispatch({
      type: "system",
      text: `API key saved for ${def.label} (stored in ~/.bigo/credentials.json)`,
    });
  };

  const currentStatus = providerStatuses.find((s) => s.def.id === providerId);
  const keyMissing = Boolean(currentStatus?.def.requiresKey && !currentStatus?.configured);
  const showStartupHints = state.entries.length === 1 && state.active.length === 0 && !keyMissing;

  const runner = useAgentRun({
    getProvider: () => props.getProvider(providerRef.current),
    getProviderById: props.getProvider,
    getProviderId: () => providerRef.current,
    cwd: props.cwd,
    getSystemPrompt: (memorySnapshot) => props.buildPrompt(customInstructionsRef.current, permissionModeRef.current, memorySnapshot),
    backgroundTasks: props.backgroundTasks,
    session: activeSession,
    getPermissionMode: () => permissionModeRef.current,
    suggestionsEnabled: props.suggestionsEnabled,
    learningEnabled,
    getMaxSteps: () => maxStepsRef.current,
    maxCostUsd: props.maxCostUsd,
    getModel: () => modelRef.current,
    getContextWindowTokens: () => contextLengthRef.current,
    getLastPromptTokens: () => lastPromptTokensRef.current,
    onStepLimitStop: () => setScrollTopLine(null),
    dispatch,
  });

  useEffect(() => {
    const sync = () => {
      const next = runner.listSubagentStatuses();
      setSubagents((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    sync();
    const id = setInterval(sync, 250);
    return () => clearInterval(id);
  }, [runner, state.active, state.entries]);

  useEffect(() => {
    if (!subagents.length) {
      if (selectedSubagentId !== null) setSelectedSubagentId(null);
      if (openedSubagentId !== null) setOpenedSubagentId(null);
      if (subagentBarFocused) setSubagentBarFocused(false);
      return;
    }
    if (!subagents.some((t) => t.id === selectedSubagentId)) {
      setSelectedSubagentId((subagents.find((t) => t.status === "running") ?? subagents[0]).id);
    }
    if (openedSubagentId && !subagents.some((t) => t.id === openedSubagentId)) setOpenedSubagentId(null);
  }, [subagents, selectedSubagentId, openedSubagentId, subagentBarFocused]);

  const exitApp = () => {
    const firstTask = [...state.entries, ...state.active].find((entry) => entry.kind === "user" && entry.text.trim() &&
      !entry.text.startsWith("<task_notification>") && !entry.text.startsWith("<bash_notification>"));
    exit(renderExitSummary(columns, theme, activeSession.exists() ? activeSession.id : undefined,
      firstTask?.kind === "user" ? firstTask.text : undefined));
  };

  const openSessions = () => {
    setSessionList(listSessionsForProject(props.cwd));
    setSessionPickerOpen(true);
  };

  const refreshChanges = () => {
    const store = new CheckpointStore(activeSession.id, activeSession.sessionsDir);
    const checkpoint = store.latest();
    setChangeReport(checkpoint ? {
      label: `From checkpoint #${checkpoint.turnSeq}${checkpoint.promptPreview ? ` · ${checkpoint.promptPreview}` : ""}`,
      files: workspaceChanges(store, checkpoint, props.cwd),
    } : { label: "", files: [] });
  };

  const closePanel = () => {
    setPanel(null);
    setOpenChange(undefined);
    setQueueEdit(undefined);
    setViewedTurn(undefined);
    setFocusedReply(undefined);
    setPanelNotice("");
    setRewindPanel({ checkpoints: [] });
  };

  const launchEditor = (file: string, deleted = false) => {
    if (editorOpen.current) return;
    if (deleted || runner.isRunning()) {
      setPanelNotice(deleted ? "This file was deleted." : "Wait for the active turn before editing.");
      return;
    }
    editorOpen.current = true;
    setPanelNotice("");
    void suspendTerminal(() => openWorkspaceFile(props.cwd, file))
      .then(() => { if (panel === "changes") refreshChanges(); })
      .catch((err: Error) => setPanelNotice(err.message))
      .finally(() => { editorOpen.current = false; });
  };

  const choosePin = (next: Pin) => {
    setPin(next);
    setPinOffset(undefined);
    setPinVisible(true);
  };

  const scrollPin = (delta: number) => {
    const next = Math.min(pinMaxOffset, Math.max(0, pinTop + delta));
    setPinOffset(pin?.kind === "log" && next === pinMaxOffset ? undefined : next);
  };

  const focusEntry = (entry: Entry, jump: boolean) => {
    setSelectionId(entry.id);
    setExpandedEntryId(undefined);
    setPanelNotice("");
    setOpenedMatch(null);
    if (entry.workId !== undefined) setExpandedWorkId(entry.workId);
    if (jump && props.alternateScreen) setWorkJumpId(entry.id);
    else if (!props.alternateScreen) setScrollTopLine(0);
  };

  const clearTranscriptFocus = () => {
    setSelectionId(undefined);
    setExpandedEntryId(undefined);
    setPanelNotice("");
  };

  const copyText = (text: string) => {
    void writeClipboardText(text)
      .then(() => setPanelNotice("Copied to clipboard."))
      .catch((err: Error) => setPanelNotice(err.message));
  };

  const selectRewind = (meta: CheckpointMeta, state: RewindPanelState) => {
    const store = new CheckpointStore(activeSession.id, activeSession.sessionsDir);
    try {
      const preview = previewRewind(store, activeSession, props.cwd, meta);
      if (!preview) throw new Error(`Checkpoint #${meta.turnSeq} is no longer available.`);
      setRewindPanel({ ...state, preview });
      setPanel("rewind");
      setPanelNotice("");
    } catch (err) {
      if (panel === "rewind") setPanelNotice((err as Error).message);
      else dispatch({ type: "system", text: `Could not preview rewind: ${(err as Error).message}` });
    }
  };

  const confirmRewind = (preview: RewindPreview) => {
    if (runner.isRunning() || runner.isCompacting() || props.backgroundTasks?.hasRunning() ||
      runner.listSubagentStatuses().some((task) => task.status === "running")) {
      setPanelNotice("Wait for active agent or background tasks before rewinding.");
      return;
    }
    const store = new CheckpointStore(activeSession.id, activeSession.sessionsDir);
    try {
      const outcome = rewindTo(store, activeSession, props.cwd, preview.meta, preview);
      if (!outcome) throw new Error(`Checkpoint #${preview.meta.turnSeq} is no longer available.`);
      closePanel();
      clearTranscriptFocus();
      runner.resetReadFiles();
      runner.syncTodos(activeSession);
      setRewindVersion((version) => version + 1);
      setScrollTopLine(null);
      setExpandedWorkId(undefined);
      setOpenedMatch(null);
      if (pin?.kind === "diff") {
        setPin(undefined);
        setPinVisible(false);
      }
      const transcript = activeSession.loadTranscript();
      const replay = entriesFromMessages(transcript.messages, 2, transcript.completedTurns);
      dispatch({
        type: "load_transcript",
        entries: [{ id: 1, kind: "welcome", project, resumed: true }, ...replay],
        nextId: replay.length + 2,
        usage: activeSession.loadUsage(),
      });
      dispatch({
        type: "system",
        text: `Rewound to checkpoint #${preview.meta.turnSeq} · changed ${outcome.restoredFiles.length} file(s) · kept ${outcome.truncatedTo} message(s).`,
      });
    } catch (err) {
      if (err instanceof RewindPreviewChangedError) {
        selectRewind(preview.meta, rewindPanel);
        setPanelNotice(err.message);
      } else {
        setPanelNotice(`Rewind failed: ${(err as Error).message}`);
      }
    }
  };

  const handleSubmit = (raw: string, images: readonly DraftImage[]) => {
    const multiline = raw.includes("\n");
    const trimmed = raw.trim();
    if (!trimmed && !images.length) return;
    if (runner.isCompacting()) return "Wait for context compaction to finish.";
    if (state.pendingPermission || state.pendingQuestion) return "Respond to the prompt above first.";
    if (!multiline && !images.length) {
      switch (trimmed) {
        case "/changes":
          if (runner.isRunning()) return "Wait for the active turn to finish before reviewing changes.";
          refreshChanges();
          setPanel("changes");
          return;
        case "/queue":
        case "/copy":
        case "/turns":
          setPanel(trimmed === "/queue" ? "queue" : trimmed === "/copy" ? "copy" : "turns");
          return;
        case "/pin":
          refreshChanges();
          setPanel("pin");
          return;
      }
    }
    if (runner.isRunning()) {
      if (images.length || (!multiline && trimmed.startsWith("/"))) {
        return "Press Enter again once the agent is idle to send commands or images.";
      }
      if (!runner.queueSteering(multiline ? raw : trimmed)) return "The agent is stopping. Press Enter again once it is idle.";
      return;
    }
    setScrollTopLine(null);
    setOpenedMatch(null);
    setExpandedWorkId(undefined);

    if (!multiline && !images.length && trimmed.startsWith("/")) {
      const [cmd, ...rest] = trimmed.split(/\s+/);
      const arg = rest.join(" ");
      if (!SLASH_COMMANDS.some((c) => c.name === cmd)) {
        const mcpPrompt = props.mcpManager?.promptCommands().find((p) => `/${p.command}` === cmd);
        if (mcpPrompt && props.mcpManager) {
          const manager = props.mcpManager;
          const values = rest;
          dispatch({ type: "system", text: `Running MCP prompt ${cmd}…` });
          void (async () => {
            try {
              const argDefs = mcpPrompt.prompt.arguments ?? [];
              const promptArgs = Object.fromEntries(argDefs.map((a, i) => [a.name, values[i] ?? ""]));
              const text = await manager.getPromptText(mcpPrompt.server, mcpPrompt.prompt.name, promptArgs);
              await runner.run(text, { displayText: `${cmd}${arg ? ` ${arg}` : ""}` });
            } catch (err) {
              dispatch({ type: "system", text: `MCP prompt failed: ${(err as Error).message}` });
            }
          })();
          return;
        }
        const skill = loadSkills(props.cwd).find((s) => s.name === cmd.slice(1));
        if (skill) {
          if (!skill.userInvocable) {
            dispatch({
              type: "system",
              text: `Skill /${skill.name} is model-invoked only and cannot be run from the input.`,
            });
          } else {
            void runner.run(buildSkillInvocationTask(skill, arg), {
              displayText: `/${skill.name}${arg ? ` ${arg}` : ""}`,
            });
          }
          return;
        }
      }
      switch (cmd) {
        case "/help":
          dispatch({ type: "system", text: HELP });
          return;
        case "/model":
          if (arg) {
            setModel(arg);
            saveSelection({ providerId: providerRef.current, model: arg });
            dispatch({ type: "system", text: `Model set to ${providerRef.current} · ${arg}` });
          } else {
            openModelPicker();
          }
          return;
        case "/providers":
          openModelPicker();
          return;
        case "/provider":
          if (arg) setProviderOnly(arg);
          else
            dispatch({
              type: "system",
              text: `Current provider: ${providerRef.current} (use /providers to pick, or /provider <id>)`,
            });
          return;
        case "/instructions":
          if (!arg) {
            dispatch({
              type: "system",
              text: customInstructionsRef.current
                ? `Custom instructions:\n${customInstructionsRef.current}`
                : "(no custom instructions — set with /instructions <text>, cleared with /instructions clear; AGENTS.md files are picked up automatically)",
            });
          } else if (arg === "clear") {
            setCustomInstructions(undefined);
            saveSelection({ instructions: "" });
            dispatch({ type: "system", text: "Custom instructions cleared." });
          } else {
            setCustomInstructions(arg);
            saveSelection({ instructions: arg });
            dispatch({ type: "system", text: "Custom instructions saved." });
          }
          return;
        case "/permissions": {
          if (arg === "allowlist" || arg.startsWith("allowlist ")) {
            const rules = loadBashAllowlist();
            if (arg === "allowlist") {
              dispatch({
                type: "system",
                text: rules.length
                  ? `Persistent bash allowlist:\n${rules.map((r, i) => `${i + 1}. ${r}`).join("\n")}`
                  : "(allowlist empty — press A at a bash prompt to allow a command always)",
              });
            } else if (arg.startsWith("allowlist remove ")) {
              const target = arg.slice("allowlist remove ".length).trim();
              const rule = /^\d+$/.test(target) ? rules[Number(target) - 1] : target;
              if (rule && removeBashAllowRule(rule)) {
                dispatch({ type: "system", text: `Removed from allowlist: ${rule}` });
              } else {
                dispatch({ type: "system", text: `No such allowlist rule: ${target || "(empty)"}` });
              }
            } else {
              dispatch({
                type: "system",
                text: "Usage: /permissions allowlist | /permissions allowlist remove <command|index>",
              });
            }
          } else if (!arg) {
            setPermissionsPickerOpen(true);
          } else {
            const parsed = parsePermissionMode(arg);
            if (!parsed) {
              dispatch({
                type: "system",
                text: `Unknown permission mode: ${arg}. Available: ${PERMISSION_MODES.map((m) => m.id).join(", ")}`,
              });
            } else {
              applyPermissionMode(parsed);
            }
          }
          return;
        }
        case "/remember": {
          if (!arg) {
            dispatch({ type: "system", text: "Usage: /remember <lesson to save>" });
          } else {
            const n = saveLessons(
              [{ type: "feedback", title: arg.slice(0, 60), lesson: arg }],
              props.cwd,
            );
            dispatch({ type: "system", text: n ? `Remembered: ${arg}` : "Already remembered (duplicate)." });
          }
          return;
        }
        case "/memory": {
          if (arg.startsWith("forget ")) {
            const q = arg.slice("forget ".length).trim();
            const n = q ? forgetMemory(q, props.cwd) : 0;
            dispatch({ type: "system", text: n ? `Forgot ${n} memor${n === 1 ? "y" : "ies"} matching “${q}”.` : `No memories matching: ${q}` });
          } else if (arg === "clear") {
            const n = clearMemory(props.cwd);
            dispatch({ type: "system", text: `Cleared ${n} memory file${n === 1 ? "" : "s"} for this project.` });
          } else if (arg === "refresh") {
            void runner.waitForMemory().then(() =>
              dispatch({ type: "system", text: "Project memory is ready for the next turn." }),
            );
          } else if (arg) {
            dispatch({ type: "system", text: "Usage: /memory | /memory refresh | /memory forget <text> | /memory clear" });
          } else {
            const index = loadMemoryIndex(props.cwd).trim();
            dispatch({
              type: "system",
              text: index || "(no memories yet — corrections, /remember items and verified outcomes are stored per project)",
            });
          }
          return;
        }
        case "/learning": {
          if (arg === "on" || arg === "off") {
            setLearningEnabled(arg === "on");
            dispatch({ type: "system", text: `Self-learning ${arg} for this session.` });
          } else {
            dispatch({
              type: "system",
              text: `Self-learning is ${learningEnabled ? "on" : "off"} for this session (toggle: /learning on|off; disable permanently with BIGO_LEARNING=0 or --no-learning).`,
            });
          }
          return;
        }
        case "/learn": {
          const [sub, ...rest] = arg.split(/\s+/).filter(Boolean);
          if (sub === "skill") {
            void runner.run(buildLearnSkillTask(loadEpisodes(props.cwd)), {
              displayText: "/learn skill — distilling a reusable skill from recent episodes…",
              recordSession: false,
            });
          } else if (sub === "refine") {
            const name = rest.join(" ").trim();
            const def = loadSkills(props.cwd).find((s) => s.name === name);
            if (!def) {
              dispatch({
                type: "system",
                text: `Unknown skill: ${name || "(none given)"}. Available: ${loadSkills(props.cwd).map((s) => s.name).join(", ") || "none"}`,
              });
            } else if (isOutside(props.cwd, def.dir)) {
              dispatch({
                type: "system",
                text: `Only project skills inside the working directory can be refined in place (${def.dir} is outside it).`,
              });
            } else {
              void runner.run(buildRefineSkillTask(def, loadEpisodes(props.cwd)), {
                displayText: `/learn refine ${def.name} — reviewing skill against recent episodes…`,
                recordSession: false,
              });
            }
          } else {
            dispatch({
              type: "system",
              text: "Usage: /learn skill | /learn refine <skill-name>",
            });
          }
          return;
        }
        case "/init":
          if (hasInitFile(props.cwd)) {
            dispatch({
              type: "system",
              text: `AGENTS.md already exists at ${getInitFilePath(props.cwd)} — delete or edit it directly.`,
            });
          } else {
            void runner.run(buildInitTask(), {
              displayText: "/init — exploring the project and generating AGENTS.md…",
              recordSession: false,
            });
          }
          return;
        case "/context": {
          if (!arg) {
            const format = (value?: number) => value === undefined ? "unknown" : value.toLocaleString("en-US");
            dispatch({
              type: "system",
              text: [
                `${providerId} · ${displayModel}`,
                `Context input ${request?.estimated ? "~" : ""}${format(request?.promptTokens)} / ${format(contextLength)} tokens${contextOverride ? " (limit override)" : ""}`,
                `Cache reads ${format(request?.cachedTokens)} · writes ${format(request?.cacheCreationTokens)}`,
                "Use /context <tokens> to set the selected model's display limit or /context auto to use provider metadata.",
              ].join("\n"),
            });
          } else {
            const tokens = /^\d+$/.test(arg) ? readContextWindow(arg) : undefined;
            if (arg !== "auto" && tokens === undefined) {
              dispatch({ type: "system", text: "Usage: /context [positive token count | auto]" });
              return;
            }
            const key = requestKey(providerRef.current, modelRef.current);
            const next = { ...contextWindows };
            if (tokens === undefined) delete next[key];
            else next[key] = tokens;
            saveSelection({ contextWindows: next });
            setContextWindows(next);
            dispatch({
              type: "system",
              text: tokens === undefined
                ? `Using provider context metadata for ${modelRef.current}.`
                : `Context display limit for ${modelRef.current} set to ${tokens.toLocaleString("en-US")} tokens.`,
            });
          }
          return;
        }
        case "/thinking": {
          if (!arg) {
            dispatch({
              type: "system",
              text: `Thinking level: ${thinkingLevelRef.current} (levels: ${THINKING_LEVELS.join(" | ")}; Ctrl+T cycles)`,
            });
          } else {
            const parsed = parseThinkingLevel(arg);
            if (!parsed) {
              dispatch({
                type: "system",
                text: `Unknown thinking level: ${arg}. Available: ${THINKING_LEVELS.join(", ")}`,
              });
            } else {
              applyThinkingLevel(parsed);
            }
          }
          return;
        }
        case "/theme": {
          const themes = listThemes(props.cwd);
          if (!arg) {
            setThemeList(themes);
            setThemePickerOpen(true);
          } else {
            const found = getTheme(arg, props.cwd);
            if (!found) {
              dispatch({
                type: "system",
                text: `Unknown theme: ${arg}. Available: ${themes.map((t) => t.name).join(", ")}`,
              });
            } else {
              setTheme(found);
              saveSelection({ theme: found.name });
              dispatch({ type: "system", text: `Theme set to ${found.label} (${found.name})` });
            }
          }
          return;
        }
        case "/skills": {
          setSkillList(loadSkills(props.cwd));
          setSkillsPickerOpen(true);
          return;
        }
        case "/tools":
          dispatch({
            type: "system",
            text: TOOLS.map((t) => `${t.name}${t.requiresPermission ? " (permission)" : ""} — ${t.description}`).join("\n"),
          });
          return;
        case "/sessions":
          openSessions();
          return;
        case "/tasks": {
          const bgTasks = props.backgroundTasks?.list() ?? [];
          if (arg.startsWith("cancel ")) {
            const target = arg.slice("cancel ".length).trim();
            const cancelledBash = props.backgroundTasks?.kill(target) ?? false;
            dispatch({
              type: "system",
              text: runner.cancelSubagent(target)
                ? `Cancelling subagent ${target}…`
                : cancelledBash
                  ? `Killing background task ${target}…`
                  : `No running task: ${target}`,
            });
          } else if (arg) {
            const t = runner.listSubagents().find((x) => x.id === arg);
            const bash = bgTasks.find((x) => x.id === arg);
            dispatch({
              type: "system",
              text: t
                ? `${t.id} · ${t.type} · ${t.status}${t.background ? " · background" : ""}\nDescription: ${t.description}\nPrompt: ${t.prompt}${t.activity ? `\nNow: ${t.activity}` : ""}${t.result ? `\nResult: ${t.result}` : ""}${t.error ? `\nError: ${t.error}` : ""}`
                : bash
                  ? `${bash.id} · bash · ${bash.status}${bash.backgrounded ? " · background" : ""}\nCommand: ${bash.command}${bash.output ? `\nOutput:\n${bash.output.slice(-2000)}` : ""}`
                  : `No such task: ${arg}`,
            });
          } else {
            const tasks = runner.listSubagents();
            const sections: string[] = [];
            if (tasks.length) {
              sections.push(
                tasks
                  .map(
                    (t) =>
                      `${t.id} · ${t.type} · ${t.status} — ${t.description}${t.activity ? ` · ↳ ${t.activity}` : ""}`,
                  )
                  .join("\n"),
              );
            }
            if (bgTasks.length) {
              sections.push(
                "Background bash:",
                ...bgTasks.map(
                  (t) =>
                    `${t.id} · bash · ${t.status}${t.backgrounded ? " · background" : ""} — ${t.command}`,
                ),
              );
            }
            dispatch({
              type: "system",
              text: sections.length
                ? sections.join("\n")
                : "(no subagents or background bash tasks yet — the agent can delegate with the delegate tool, or run bash with run_in_background)",
            });
          }
          return;
        }
        case "/session":
          dispatch({ type: "system", text: `${activeSession.id}\n${activeSession.file}` });
          return;
        case "/todos":
          dispatch({ type: "system", text: formatTodos(runner.getTodos()) });
          return;
        case "/usage":
          dispatch({ type: "system", text: formatUsageReport(activeSession.loadUsage()) });
          return;
        case "/max": {
          if (!arg) {
            dispatch({ type: "system", text: `Max steps: ${formatMaxSteps(maxStepsRef.current)} (session only)` });
            return;
          }
          const parsed = parseMaxStepsArg(arg);
          if (parsed === null) {
            dispatch({ type: "system", text: `Usage: /max | /max <n> | /max inf (reset to unlimited)` });
            return;
          }
          setMaxSteps(parsed);
          maxStepsRef.current = parsed;
          dispatch({
            type: "system",
            text: `Max steps set to ${formatMaxSteps(parsed)} for this session (applies to the next task).`,
          });
          return;
        }
        case "/new": {
          clearTranscriptFocus();
          runner.cancelAllSubagents();
          const store = new SessionStore();
          runner.resetTodos();
          setActiveSession(store);
          setScrollTopLine(null);
          dispatch({
            type: "load_transcript",
            entries: [{ id: 1, kind: "welcome", project, resumed: false }],
            nextId: 2,
          });
          dispatch({
            type: "system",
            text: `New session ${store.id} started (previous session kept — resume it with /sessions).`,
          });
          return;
        }
        case "/mouse": {
          if (arg === "on" || arg === "off") {
            setMouseEnabled(arg === "on");
            dispatch({
              type: "system",
              text:
                arg === "on"
                  ? "Mouse reporting on (wheel scrolls the transcript)."
                  : "Mouse reporting off — drag to select text in your terminal, then copy with its shortcut (e.g. Ctrl+Shift+C). Wheel scrolling is disabled until /mouse on.",
            });
          } else if (arg) {
            dispatch({ type: "system", text: "Usage: /mouse | /mouse on | /mouse off" });
          } else {
            dispatch({
              type: "system",
              text: `Mouse reporting is ${mouseEnabled ? "on" : "off"} (${props.alternateScreen ? "alternate-screen TUI" : "inline mode — terminal selection already works"}). Toggle with /mouse on|off.`,
            });
          }
          return;
        }
        case "/mcp": {
          const manager = props.mcpManager;
          if (!manager) {
            dispatch({ type: "system", text: "MCP is disabled (restart without --no-mcp / BIGO_MCP=off to enable)." });
            return;
          }
          const [sub, target] = arg.split(/\s+/).filter(Boolean);
          if (!arg) {
            dispatch({ type: "system", text: formatMcpServers(manager.listServers(), manager.configErrors()) });
          } else if (sub === "approve" && target) {
            void manager
              .approve(target)
              .then(() => dispatch({ type: "system", text: `MCP server ${target} approved and connected.` }))
              .catch((err) => dispatch({ type: "system", text: `MCP approve failed: ${(err as Error).message}` }));
          } else if (sub === "reconnect" && target) {
            void manager
              .reconnect(target)
              .then(() => dispatch({ type: "system", text: `MCP server ${target} reconnected.` }))
              .catch((err) => dispatch({ type: "system", text: `MCP reconnect failed: ${(err as Error).message}` }));
          } else {
            const state = manager.getServer(sub);
            dispatch({
              type: "system",
              text: state
                ? formatMcpServerDetail(state)
                : `Unknown MCP server: ${sub}\n${formatMcpServers(manager.listServers(), manager.configErrors())}`,
            });
          }
          return;
        }
        case "/scratch": {
          if (arg === "clear") {
            const n = clearScratch(activeSession.scratchDir);
            dispatch({
              type: "system",
              text: n ? `Scratchpad cleared (${n} ${n === 1 ? "entry" : "entries"} removed).` : "(scratchpad already empty)",
            });
          } else if (arg) {
            dispatch({ type: "system", text: "Usage: /scratch | /scratch clear" });
          } else {
            const entries = listScratch(activeSession.scratchDir);
            dispatch({
              type: "system",
              text: `Scratchpad ${activeSession.scratchDir}\n${formatScratchList(entries)}`,
            });
          }
          return;
        }
        case "/rewind":
        case "/undo": {
          const store = new CheckpointStore(activeSession.id, activeSession.sessionsDir);
          const metas = store.list();
          const epoch = activeSession.clearEpoch();
          const state = { checkpoints: metas.filter((meta) => meta.clearEpoch === epoch).reverse() };
          if (cmd === "/rewind" && !arg) {
            setRewindPanel(state);
            setPanel("rewind");
          } else {
            if (arg && (cmd === "/undo" || !/^[1-9]\d*$/.test(arg))) return "Usage: /rewind [checkpoint number] or /undo";
            const meta = cmd === "/undo" ? state.checkpoints[0] : metas.find((item) => item.turnSeq === Number(arg));
            if (!meta) return cmd === "/undo" ? "No checkpoint to undo." : `No checkpoint #${arg}. Use /rewind to open the picker.`;
            selectRewind(meta, { ...state, direct: true });
          }
          return;
        }
        case "/compact": {
          void runner.compact()
            .then((result) => {
              dispatch({
                type: "system",
                text: result === undefined ? "Compaction interrupted."
                  : result === null ? "(nothing to compact yet — context is still small)"
                    : `Context compacted · freed ~${Math.round(result.savedChars / 4).toLocaleString()} tokens${result.summarized ? " (model summary)" : " (mechanical fallback)"}`,
              });
            })
            .catch((err) => dispatch({ type: "system", text: `Compact failed: ${(err as Error).message}` }));
          return;
        }
        case "/clear":
          activeSession.append({ type: "clear" });
          runner.resetTodos();
          dispatch({ type: "clear_context" });
          dispatch({ type: "system", text: "(context cleared for next task)" });
          return;
        case "/exit":
        case "/quit":
          exitApp();
          return;
        default:
          dispatch({ type: "system", text: `Unknown command: ${cmd} (try /help)` });
          return;
      }
    }

    void runner.run(multiline && trimmed ? raw : trimmed, { images });
  };

  const modalOpen = pickerOpen || themePickerOpen || sessionPickerOpen || permissionsPickerOpen ||
    skillsPickerOpen || apiKeyDef !== null || state.pendingQuestion !== null || panel !== null;
  const searchBlocked = modalOpen || state.pendingPermission !== null;
  const searchVisible = searchOpen && !searchBlocked;
  const reviewingSteps = state.pendingQuestion?.optionsOnly === true;
  const canScrollTranscript = !searchVisible && !state.pendingPermission && (!modalOpen || reviewingSteps);
  const chromeLines = controlsHeight || 8;
  const maxScrollTop = Math.max(0, contentHeight - viewportHeight);
  const scrollTop = Math.min(scrollTopLine ?? maxScrollTop, maxScrollTop);
  const latestWorkId = useMemo(() => {
    for (let i = state.entries.length - 1; i >= 0; i--) {
      const entry = state.entries[i];
      if (entry.kind === "work") return entry.id;
      if (entry.workId === undefined && isExpandableEntry(entry) && (entry.kind !== "tool" || !entry.detailOnly)) break;
    }
  }, [state.entries]);
  const inlineEntries = useMemo(() => props.alternateScreen ? [] : state.entries.filter((entry) =>
    entry.workId === undefined && (entry.kind !== "tool" || !entry.detailOnly),
  ), [state.entries, props.alternateScreen]);
  const inlineActive = useMemo(() => props.alternateScreen ? [] : state.active.filter((entry) =>
    entry.kind !== "tool" || !entry.detailOnly,
  ), [state.active, props.alternateScreen]);
  const inlineWork = useMemo(() => props.alternateScreen || expandedWorkId === undefined
    ? []
    : state.entries.filter((entry) => entry.workId === expandedWorkId),
  [props.alternateScreen, expandedWorkId, state.entries]);

  useEffect(() => {
    if (searchBlocked) setSearchOpen(false);
  }, [searchBlocked]);
  const reviewingApproval = approvalReviewId !== undefined && approvalReviewId === state.pendingPermission?.requestId;
  useEffect(() => {
    if (!reviewingApproval) setApprovalReviewId(undefined);
  }, [reviewingApproval]);

  useEffect(() => {
    if (!props.alternateScreen || (workJumpId === undefined && !openedMatch)) return;
    const top = transcriptEntryTop(focusedEntryRef.current, contentRef.current);
    if (top !== undefined) {
      setScrollTopLine(top + (workJumpId === undefined ? openedMatch?.offset ?? 0 : 0));
    }
    if (workJumpId !== undefined) setWorkJumpId(undefined);
  }, [openedMatch, props.alternateScreen, workJumpId]);

  const toggleWork = (id: number) => {
    setOpenedMatch(null);
    if (expandedWorkId === id) {
      setExpandedWorkId(undefined);
      return;
    }
    setExpandedWorkId(id);
    if (props.alternateScreen) setWorkJumpId(id);
    else setScrollTopLine(0);
  };

  const openSearchMatch = (match: TranscriptMatch) => {
    const entry = state.entries.find((entry) => entry.id === match.entryId) ??
      state.active.find((entry) => entry.id === match.entryId);
    if (!entry) return;
    if (props.alternateScreen && entry.workId !== undefined) setExpandedWorkId(entry.workId);
    const entryWidth = props.alternateScreen ? transcriptWidth : Math.max(1, width - 2);
    const frame = renderToString(
      <ThemeProvider theme={theme}>
        <EntryView entry={entry} spinner="" width={entryWidth} showFullResults />
      </ThemeProvider>,
      { columns: entryWidth },
    );
    const offset = Math.max(0, locateTranscriptMatch(frame, match) - 1);
    setOpenedMatch({ entry, match, offset, rows: frame.split("\n").length });
    setSearchOpen(false);
  };

  const scrollTranscript = (delta: number) => {
    setScrollTopLine((current) => {
      const top = Math.min(current ?? maxScrollTop, maxScrollTop);
      const next = Math.max(0, Math.min(top + delta, maxScrollTop));
      return next === maxScrollTop ? null : next;
    });
  };

  // Global keys: permission answers + interrupt. Typing itself lives in InputBox.
  useInput((input, key) => {
    if (searchVisible || reviewingApproval || key.eventType === "release" ||
      (modalOpen && !reviewingSteps && !state.pendingPermission)) return;
    if (!key.escape) clearEscapeArm();
    if (!modalOpen && key.ctrl && input === "t") {
      applyThinkingLevel(nextThinkingLevel(thinkingLevelRef.current));
      return;
    }
    if (key.ctrl && input === "o") {
      const workId = expandedWorkId ?? latestWorkId;
      if (!state.running && workId !== undefined && (!openedMatch || openedMatch.entry.workId !== undefined)) {
        toggleWork(workId);
      } else if (openedMatch?.entry.kind === "tool" || openedMatch?.entry.kind === "subagent") setOpenedMatch(null);
      else setShowFullResults((v) => !v);
      return;
    }
    if (!modalOpen && key.ctrl && input === "f") {
      if (!props.alternateScreen) {
        setOpenedMatch(null);
        setExpandedWorkId(undefined);
      }
      setSearchOpen(true);
      return;
    }
    if (!modalOpen && !state.pendingPermission && key.ctrl && input === "r" && !runner.isRunning() && !runner.isCompacting()) {
      openSessions();
      return;
    }
    if (state.pendingPermission && !key.escape) {
      const { requestId, toolName } = state.pendingPermission;
      if (input === "y" || input === "Y") runner.resolvePermission(true, undefined, requestId);
      else if (input === "A" && toolName === "bash") runner.resolvePermission(true, "persistent", requestId);
      else if (input === "a") runner.resolvePermission(true, "session", requestId);
      else if (input === "n" || input === "N") runner.resolvePermission(false, undefined, requestId);
      else if (input === "v") setApprovalReviewId(requestId);
      else if (key.ctrl && input === "c") runner.abort();
      return;
    }
    if (!modalOpen && !state.pendingPermission && !subagentBarFocused) {
      if (key.ctrl && input === "p") {
        if (pin) setPinVisible((visible) => !visible);
        else {
          refreshChanges();
          setPanel("pin");
        }
        return;
      }
      if (pin && pinVisible && key.ctrl && (key.pageUp || key.pageDown)) {
        scrollPin((key.pageUp ? -1 : 1) * pinRows);
        return;
      }
      if (key.ctrl && input === "g") {
        if (selectedEntry) clearTranscriptFocus();
        else if (selectable.length) focusEntry(selectable[selectable.length - 1], true);
        return;
      }
      if (selectedEntry) {
        if (key.escape || (key.ctrl && input === "c" && !state.running)) {
          clearTranscriptFocus();
          return;
        }
        if ((key.upArrow || key.downArrow) && !key.ctrl && !key.meta && !key.shift) {
          const from = selectable.indexOf(selectedEntry);
          const next = selectable[from + (key.upArrow ? -1 : 1)];
          if (next) focusEntry(next, true);
          return;
        }
        if (key.return && !key.shift) {
          if (selectedEntry.kind === "work") toggleWork(selectedEntry.id);
          else if (isExpandableEntry(selectedEntry)) {
            setExpandedEntryId((id) => id === selectedEntry.id ? undefined : selectedEntry.id);
          }
          return;
        }
        if (!key.ctrl && !key.meta) {
          if (input === "c") {
            const text = entryCopyText(selectedEntry);
            if (text) copyText(text);
          }
          if (input === "b" && selectedEntry.kind === "assistant") {
            setFocusedReply(selectedEntry.text);
            setPanel("copy");
          }
          if (input === "e") {
            if (selectedEntry.kind === "user" && selectedEntry.text.trim()) {
              setRecalledPrompt({ text: selectedEntry.text, sessionId: activeSession.id });
              clearTranscriptFocus();
            } else {
              const file = selectedEntry.kind === "tool" ? selectedEntry.filePath
                : selectedEntry.kind === "assistant" ? parseFileMentions(selectedEntry.text).find((mention) => mention.complete)?.path
                  : undefined;
              if (file) launchEditor(file);
            }
          }
          if (input === "p" && selectedEntry.kind === "tool") {
            const backgroundId = /\[(?:started in|moved to) background as ([\w-]+)/.exec(selectedEntry.result ?? "")?.[1];
            if (backgroundId && props.backgroundTasks?.get(backgroundId)) choosePin({ kind: "log", id: backgroundId });
            else if (selectedEntry.preview) choosePin({ kind: "diff", title: selectedEntry.filePath ?? selectedEntry.name, text: selectedEntry.preview });
            else if (selectedEntry.result) choosePin({ kind: "text", title: selectedEntry.name, text: selectedEntry.result });
          }
        }
      }
    }
    if (!state.pendingPermission && subagentBarFocused && !modalOpen && subagents.length) {
      const selected = subagents.find((t) => t.id === selectedSubagentId) ?? subagents[0];
      if (key.escape) {
        if (openedSubagentId) setOpenedSubagentId(null);
        else setSubagentBarFocused(false);
        return;
      }
      if (key.upArrow || key.downArrow) {
        const index = Math.max(0, subagents.findIndex((t) => t.id === selected.id));
        const next = subagents[(index + (key.upArrow ? -1 : 1) + subagents.length) % subagents.length];
        setSelectedSubagentId(next.id);
        return;
      }
      if (key.return) {
        setOpenedSubagentId((id) => (id === selected.id ? null : selected.id));
        return;
      }
      if (!key.ctrl && input === "x" || (key.ctrl && input === "c")) {
        const target = openedSubagentId ?? selected.id;
        if (runner.cancelSubagent(target)) dispatch({ type: "system", text: `Cancelling subagent ${target}…` });
        return;
      }
      return;
    }
    // Press Esc twice quickly to stop the run (like Ctrl-C, but without exiting).
    if ((!modalOpen || state.pendingPermission) && state.running && key.escape) {
      if (fileMenuOpen && !searchBlocked && !subagentBarFocused) return;
      if (escapeArmedRef.current) {
        clearEscapeArm();
        runner.abort();
      } else {
        escapeArmedRef.current = true;
        setEscapeArmed(true);
        escapeTimerRef.current = setTimeout(clearEscapeArm, ESCAPE_ARM_MS);
      }
      return;
    }
    if ((props.alternateScreen || selectedEntry || inlineWork.length > 0) && canScrollTranscript) {
      const pageStep = Math.max(1, viewportHeight - 1);
      if (key.pageUp || ((key.ctrl || key.meta || key.shift) && key.upArrow)) {
        scrollTranscript(key.pageUp ? -pageStep : -3);
        return;
      }
      if (key.pageDown || ((key.ctrl || key.meta || key.shift) && key.downArrow)) {
        scrollTranscript(key.pageDown ? pageStep : 3);
        return;
      }
    }
    if (!modalOpen && state.running && key.ctrl && input === "b") {
      const id = runner.backgroundCurrentBash();
      if (id) dispatch({ type: "system", text: `Moved ${id} to background (Ctrl+B). It keeps running; you'll be notified when it finishes.` });
      return;
    }
    if (!modalOpen && (state.running || state.compacting) && key.ctrl && input === "c") runner.abort();
  });

  useTranscriptMouse(props.alternateScreen && mouseEnabled, (direction, row, column) => {
    if (hitTest(pinRef.current, row, column)) scrollPin(direction * 3);
    else if (canScrollTranscript && hitTest(viewportRef.current, row, column)) scrollTranscript(direction * 3);
  }, (row, column) => {
    if (dispatchMouseClick(mouseTargets.current, row, column)) return;
    if (!canScrollTranscript) return;
    if (!hitTest(viewportRef.current, row, column)) {
      if (selectedEntry && !hitTest(pinRef.current, row, column)) clearTranscriptFocus();
      return;
    }
    const y = row - (terminalBounds(viewportRef.current)?.top ?? 0) + scrollTop;
    for (const [id, node] of entryNodes.current) {
      const top = transcriptEntryTop(node, contentRef.current);
      if (top === undefined || y < top || y >= top + (node.yogaNode?.getComputedHeight() ?? 0)) continue;
      const entry = selectable.find((item) => item.id === id);
      if (!entry) return;
      if (entry.kind === "work") toggleWork(id);
      focusEntry(entry, false);
      return;
    }
  });

  const spinner = SPINNER_FRAMES[tick % SPINNER_FRAMES.length];
  const elapsedMs = state.running && state.startedAt ? Date.now() - state.startedAt : 0;
  const transcriptProps = { spinner, width: transcriptWidth, showFullResults };
  const queuedPreview = runner.queuedMessages.slice(0, 3);
  const visiblePanel = !state.pendingPermission && !state.pendingQuestion ? panel : null;
  const editingChange = changeReport.files.find((file) => file.path === openChange);
  const outline = visiblePanel === "turns" ? conversationTurns([...state.entries, ...state.active]).reverse() : [];
  const copyItems = visiblePanel === "copy"
    ? focusedReply === undefined ? copyChoices(transcriptEntries) : replyCopyChoices(focusedReply)
    : [];
  const pinChoices: { label: string; pin: Pin }[] = visiblePanel === "pin" ? [
    ...changeReport.files.map((file) => ({
      label: `Diff · ${file.path}`,
      pin: { kind: "diff" as const, title: file.path, text: file.diff },
    })),
    ...bgTasks.map((task) => ({
      label: `Log · ${task.id} · ${task.command}`,
      pin: { kind: "log" as const, id: task.id },
    })),
  ] : [];
  const activePanel = reviewingApproval && state.pendingPermission ? (
    <ApprovalReview
      key={approvalReviewId}
      permission={state.pendingPermission}
      onClose={() => setApprovalReviewId(undefined)}
      onAbort={runner.abort}
      onDecision={(allow, reason) => {
        runner.resolvePermission(allow, undefined, approvalReviewId, reason);
        setApprovalReviewId(undefined);
      }}
    />
  ) : visiblePanel === "rewind" ? (
    <RewindPanel
      state={rewindPanel}
      onSelect={(meta) => selectRewind(meta, rewindPanel)}
      onBack={() => {
        setRewindPanel({ checkpoints: rewindPanel.checkpoints });
        setPanelNotice("");
      }}
      onConfirm={confirmRewind}
      onClose={closePanel}
    />
  ) : visiblePanel === "changes" ? (
    editingChange ? (
      <DiffPage
        key={editingChange.path}
        title={editingChange.path}
        text={editingChange.diff}
        hint="e Open in editor · p Pin diff · Esc file list"
        onClose={() => { setOpenChange(undefined); setPanelNotice(""); }}
        actions={[
          { label: "Open in editor", run: () => launchEditor(editingChange.path, editingChange.status === "deleted") },
          { label: "Pin diff", run: () => { choosePin({ kind: "diff", title: editingChange.path, text: editingChange.diff }); closePanel(); } },
        ]}
        onAction={(input, key) => {
          if (key.ctrl || key.meta) return;
          if (input === "e") launchEditor(editingChange.path, editingChange.status === "deleted");
          if (input === "p") {
            choosePin({ kind: "diff", title: editingChange.path, text: editingChange.diff });
            closePanel();
          }
        }}
      />
    ) : (
      <ActionMenu
        title={`Changed files${changeReport.label ? ` · ${changeReport.label}` : ""}`}
        items={changeReport.files.map((file) => `${file.path} · ${file.status}${file.additions === undefined ? "" : ` · +${file.additions} -${file.deletions}`}`)}
        empty={changeReport.label ? "No changes found in the checkpointed files." : "No file checkpoint in this session."}
        hint="↑↓ select · Enter diff · e Open in editor · Esc close"
        onClose={closePanel}
        onSelect={(index) => setOpenChange(changeReport.files[index].path)}
        onAction={(index, input, key) => {
          const file = changeReport.files[index];
          if (!key.ctrl && !key.meta && input === "e") launchEditor(file.path, file.status === "deleted");
        }}
      />
    )
  ) : visiblePanel === "queue" ? (
    queueEdit ? (
      <Panel title={`Edit queued message ${queueEdit.index + 1}`} hint="Enter save · Shift+Enter new line · Esc back">
        <InputBox
          key={queueEdit.index}
          disabled={false}
          plainText
          initialDraft={queueEdit.draft}
          onDraftChange={(draft) => setQueueEdit((edit) => edit && { ...edit, draft })}
          placeholder="Replace the message"
          onEscape={() => setQueueEdit(undefined)}
          onExit={() => setQueueEdit(undefined)}
          onSubmit={(text) => {
            if (!text.trim()) return "Enter a message or use Esc and Delete to remove it.";
            const next = queueEdit.snapshot.map((message, index) => index === queueEdit.index ? text : message);
            if (!runner.updateQueuedMessages(queueEdit.snapshot, next)) return "The queue changed. Press Esc to refresh.";
            setQueueEdit(undefined);
          }}
        />
      </Panel>
    ) : (
      <ActionMenu
        title="Queued messages"
        items={runner.queuedMessages}
        empty="No messages waiting to be delivered."
        hint="↑↓ select · Enter edit · Shift+↑↓ move · Del remove · Esc close"
        onSelect={(index) => setQueueEdit({ index, snapshot: runner.queuedMessages, draft: runner.queuedMessages[index] })}
        onClose={closePanel}
        onAction={(index, _input, key) => {
          const next = [...runner.queuedMessages];
          if (key.backspace || key.delete) {
            next.splice(index, 1);
            runner.updateQueuedMessages(runner.queuedMessages, next);
          } else if (key.shift && (key.upArrow || key.downArrow)) {
            const destination = index + (key.upArrow ? -1 : 1);
            if (destination < 0 || destination >= next.length) return;
            [next[index], next[destination]] = [next[destination], next[index]];
            if (runner.updateQueuedMessages(runner.queuedMessages, next)) return destination;
          }
        }}
      />
    )
  ) : visiblePanel === "copy" ? (
    <ActionMenu
      title="Copy to clipboard"
      items={copyItems.map((item) => item.label)}
      empty="No reply, code block, or shell command available."
      hint="↑↓ select · Enter copy · Esc close"
      onClose={closePanel}
      onSelect={(index) => copyText(copyItems[index].text)}
    />
  ) : visiblePanel === "pin" ? (
    <ActionMenu
      title="Pin a diff or background log"
      items={pinChoices.map((item) => item.label)}
      empty="No checkpoint changes or background tasks to pin."
      hint="↑↓ select · Enter pin · Esc close"
      onClose={closePanel}
      onSelect={(index) => {
        choosePin(pinChoices[index].pin);
        closePanel();
      }}
    />
  ) : visiblePanel === "turns" ? (
    viewedTurn ? <TurnPreview entries={viewedTurn.entries} width={width} onClose={() => setViewedTurn(undefined)} /> : (
      <ActionMenu
        title="Conversation turns"
        items={outline.map(({ prompt }, index) => `${outline.length - index} · ${prompt.text || "(image attachment)"}`)}
        empty="No user turns in this session."
        onClose={closePanel}
        onSelect={(index) => {
          const turn = outline[index];
          if (!props.alternateScreen) return setViewedTurn(turn);
          setOpenedMatch(null);
          setExpandedWorkId(undefined);
          setWorkJumpId(turn.prompt.id);
          closePanel();
        }}
      />
    )
  ) : null;

  const controls = (
    <Box ref={props.alternateScreen ? undefined : controlsRef} flexDirection="column" flexShrink={0}>
      {state.pendingPermission && (
        <PermissionPrompt
          toolName={state.pendingPermission.toolName}
          argsSummary={state.pendingPermission.argsSummary}
          subagentLabel={state.pendingPermission.subagentLabel}
          onReview={reviewingApproval ? undefined : () => setApprovalReviewId(state.pendingPermission?.requestId)}
        />
      )}
      {themePickerOpen && (
        <ThemePicker
          themes={themeList}
          currentThemeName={theme.name}
          onSelect={(t) => {
            setTheme(t);
            saveSelection({ theme: t.name });
            setThemePickerOpen(false);
            dispatch({ type: "system", text: `Theme set to ${t.label} (${t.name})` });
          }}
          onClose={() => setThemePickerOpen(false)}
          width={width}
        />
      )}
      {skillsPickerOpen && (
        <SkillsPicker
          skills={skillList}
          onSelect={(skill) => {
            setSkillsPickerOpen(false);
            void runner.run(buildSkillInvocationTask(skill, ""), {
              displayText: `/${skill.name}`,
            });
          }}
          onClose={() => setSkillsPickerOpen(false)}
          width={width}
        />
      )}
      {sessionPickerOpen && (
        <SessionPicker
          sessions={sessionList}
          currentSessionId={activeSession.id}
          onSelect={(info) => {
            setSessionPickerOpen(false);
            if (info.id === activeSession.id) return;
            clearTranscriptFocus();
            runner.cancelAllSubagents();
            const store = new SessionStore(info.id);
            store.ensureMeta(props.cwd);
            store.touch(props.cwd);
            setActiveSession(store);
            setScrollTopLine(null);
            setOpenedMatch(null);
            setExpandedWorkId(undefined);
            const transcript = store.loadTranscript();
            const replay = entriesFromMessages(transcript.messages, 2, transcript.completedTurns);
            dispatch({
              type: "load_transcript",
              entries: [{ id: 1, kind: "welcome", project, resumed: true }, ...replay],
              nextId: 2 + replay.length,
              usage: store.loadUsage(),
            });
          }}
          onClose={() => setSessionPickerOpen(false)}
          width={width}
        />
      )}
      {state.pendingQuestion && (
        <QuestionPrompt
          question={state.pendingQuestion.question}
          options={state.pendingQuestion.options}
          optionsOnly={state.pendingQuestion.optionsOnly}
          reviewTranscript={reviewingSteps && props.alternateScreen}
          onAnswer={(a) => runner.resolveQuestion(a)}
          onCancel={() => runner.resolveQuestion(null)}
          width={width}
        />
      )}
      {permissionsPickerOpen && (
        <PermissionsPicker
          currentMode={permissionMode}
          onSelect={(mode) => {
            setPermissionsPickerOpen(false);
            applyPermissionMode(mode);
          }}
          onClose={() => setPermissionsPickerOpen(false)}
          width={width}
        />
      )}
      {apiKeyDef && (
        <ApiKeyPrompt
          def={apiKeyDef}
          onSubmit={handleSaveApiKey}
          onClose={() => setApiKeyDef(null)}
          width={width}
        />
      )}
      {pickerOpen && !apiKeyDef && (
        <ModelPicker
          statuses={providerStatuses}
          currentProviderId={providerId}
          currentModel={model}
          loadModels={loadModels}
          getRequestMetrics={(id, name) => state.requests[requestKey(id, name)]}
          getContextWindowOverride={(id, name) => contextWindows[requestKey(id, name)]}
          onSelect={applySelection}
          onRequestApiKey={(def) => setApiKeyDef(def)}
          suggestedModel={routingHint?.model}
          suggestedForProvider={routingHint?.providerId}
          onClose={() => setPickerOpen(false)}
          spinner={spinner}
          width={width}
        />
      )}
      <Box display={searchVisible ? "none" : "flex"} flexDirection="column">
        <TodoPanel store={runner.todos} width={width} />
        {queuedPreview.length > 0 && (
          <Box flexDirection="column" paddingX={2}>
            <Text color={theme.colors.muted} wrap="truncate-end">
              Queued messages ({runner.queuedMessages.length})
              {runner.queuedMessages.length > queuedPreview.length && ` · showing first ${queuedPreview.length}`}
            </Text>
            {queuedPreview.map((message, index) => (
              <Text key={index} color={theme.colors.text} wrap="truncate-end">{message.trim().replace(/\s+/g, " ")}</Text>
            ))}
          </Box>
        )}
        <InputBox
          key={activeSession.id}
          initialDraft={initialDraft}
          recalledPrompt={recalledPrompt?.sessionId === activeSession.id ? recalledPrompt : undefined}
          onRecallApplied={() => setRecalledPrompt(undefined)}
          onDraftChange={(text) => {
            try {
              activeSession.saveDraft(text, props.cwd);
            } catch (err) {
              dispatch({ type: "system", text: `Could not save draft: ${(err as Error).message}` });
            }
          }}
          cwd={props.cwd}
          onFileMenuChange={setFileMenuOpen}
          disabled={searchBlocked || searchVisible || Boolean(selectedEntry) || subagentBarFocused || (state.compacting && !state.running)}
          placeholder={
            subagentBarFocused
              ? "Subagents focused — ↑↓ select · Enter view · x/Ctrl-C stop · Esc back"
              : state.pendingQuestion
              ? "Answer the question above…"
              : modalOpen
                ? "Close the picker (Esc) to type"
                : state.pendingPermission
                  ? "Waiting for permission…"
                  : state.compacting && !state.running
                    ? "Ctrl+C to stop compaction"
                  : state.running
                    ? "Enter to queue a message · Esc twice or Ctrl-C to stop"
                    : showStartupHints ? "Type a message" : "Type a message, / for commands"
          }
          showStartupHints={showStartupHints}
          onSubmit={handleSubmit}
          onExit={() => { if (!runner.isRunning()) exitApp(); }}
          onJumpToSubagents={subagents.length ? () => setSubagentBarFocused(true) : undefined}
          onCyclePermissionMode={cyclePermissionMode}
          interruptFeedback={escapeArmed && state.running ? "Press Esc again to stop the agent (or Ctrl-C)" : null}
          extraSlashCommands={skillCommands}
          historyScopeKey={`${activeSession.id}:${rewindVersion}`}
          seedHistory={sessionSeedHistory}
          suggestionText={state.suggestion}
          onAcceptSuggestion={() => dispatch({ type: "suggestion_clear" })}
          onDismissSuggestion={() => dispatch({ type: "suggestion_dismiss" })}
        />
      </Box>
      {searchVisible && (
        <TranscriptSearch
          entries={state.entries}
          active={state.active}
          onOpen={openSearchMatch}
          onClose={() => setSearchOpen(false)}
        />
      )}
      <StatusBar
        running={state.running}
        compacting={state.compacting}
        reviewingSteps={reviewingSteps}
        elapsedMs={elapsedMs}
        tick={tick}
        model={model}
        providerId={providerId}
        usage={state.liveUsage ? addUsage(state.usage, state.liveUsage) : state.usage}
        request={request}
        contextWindow={contextLength}
        permissionMode={permissionMode}
        thinkingLevel={thinkingLevel}
        thinkingSupported={Boolean(reasoningStyle && reasoningStyle !== "none")}
        keyMissing={keyMissing}
        showFullResults={showFullResults}
        scrolled={scrollTop < maxScrollTop}
        bashRunning={fgBashRunning}
        width={width}
      />
      <SubagentBar tasks={subagents} focused={subagentBarFocused} selectedId={selectedSubagentId} openedId={openedSubagentId} spinner={spinner} width={width} />
      <BackgroundBar tasks={bgTasks} spinner={spinner} width={width} />
    </Box>
  );

  const pinnedView = pin && pinVisible && !activePanel && !searchVisible && (
    <PinnedView
      title={pin.kind !== "log" ? pin.title : `${pin.id} · ${pinnedTask?.status ?? "unavailable"} · ${pinnedTask?.command ?? ""}`}
      lines={pinLines}
      offset={pinTop}
      diff={pin.kind === "diff"}
      width={pinWidth}
      rows={pinRows}
      panelRef={pinRef}
      onClose={() => setPinVisible(false)}
    />
  );
  const selectionHint = selectedEntry && !searchBlocked && !searchVisible && (
    <Text color={theme.colors.accent} wrap="truncate-end">
      Transcript · ↑↓ select
      {selectedEntry.kind === "work" || isExpandableEntry(selectedEntry) ? " · Enter expand/collapse" : ""}
      {entryCopyText(selectedEntry) ? " · c copy" : ""}
      {selectedEntry.kind === "assistant" ? " · b copy code" : ""}
      {selectedEntry.kind === "user" && selectedEntry.text.trim() ? " · e edit prompt" : ""}
      {selectedEntry.kind === "tool" && selectedEntry.filePath ? " · e open file" : ""}
      {selectedEntry.kind === "tool" && (selectedEntry.preview || selectedEntry.result) ? " · p pin" : ""}
      {" · Esc input"}
    </Text>
  );

  return (
    <MouseTargetContext.Provider value={props.alternateScreen && mouseEnabled ? mouseTargets.current : null}>
    <ThemeProvider theme={theme}>
      <Box
        flexDirection="column"
        width={columns}
        paddingX={gutter}
        maxHeight={props.alternateScreen ? height : undefined}
        overflowY={props.alternateScreen ? "hidden" : undefined}
      >
        {props.alternateScreen ? (activePanel ?? (
          <Box flexDirection="row" gap={pinnedSideBySide ? 1 : 0} flexShrink={1} minHeight={0}>
            <TranscriptViewport
              {...transcriptProps}
              entries={state.entries}
              active={state.active}
              offset={scrollTop}
              viewportHeight={viewportHeight || height}
              viewportRef={viewportRef}
              contentRef={contentRef}
              focusedEntryId={workJumpId ?? selectedEntry?.id ?? openedMatch?.entry.id}
              focusedEntryRef={focusedEntryRef}
              foldCompletedWork
              expandedWorkId={expandedWorkId}
              entryNodes={entryNodes.current}
              selectedEntryId={selectedEntry?.id}
              expandedEntryId={expandedEntryId}
            />
            {pinnedSideBySide && pinnedView}
          </Box>
        )) : (
          <>
            <Transcript {...transcriptProps} entries={inlineEntries} active={activePanel ? [] : inlineActive} height={height} chromeLines={chromeLines} />
            {activePanel}
            {!activePanel && selectedEntry && (
              <Box maxHeight={Math.max(3, height - chromeLines - 2)} overflowY="hidden">
                <TranscriptViewport
                  entries={selectedEntry.kind === "work" && selectedEntry.id === expandedWorkId
                    ? state.entries.filter((entry) => entry.workId === selectedEntry.id) : [selectedEntry]}
                  active={[]}
                  width={width}
                  spinner={spinner}
                  selectedEntryId={selectedEntry.id}
                  expandedEntryId={expandedEntryId}
                  offset={scrollTop}
                  viewportHeight={Math.max(3, height - chromeLines - 2)}
                  viewportRef={viewportRef}
                  contentRef={contentRef}
                />
              </Box>
            )}
            {!activePanel && !selectedEntry && inlineWork.length > 0 && (
              <Box flexDirection="column" maxHeight={Math.max(3, height - chromeLines)} overflowY="hidden">
                <Text color={theme.colors.muted}>Work details · Ctrl+O closes · PgUp/PgDn scrolls</Text>
                <TranscriptViewport
                  entries={inlineWork}
                  active={[]}
                  width={width}
                  spinner={spinner}
                  showFullResults
                  offset={scrollTop}
                  viewportHeight={viewportHeight || height}
                  viewportRef={viewportRef}
                  contentRef={contentRef}
                />
              </Box>
            )}
            {!activePanel && !selectedEntry && openedMatch && (
              <Box flexDirection="column" borderStyle="round" borderColor={theme.colors.border}>
                <Text color={theme.colors.muted} wrap="truncate-end">{openedMatch.match.label} · Search result</Text>
                <MatchExcerpt match={openedMatch.match} />
                <Box maxHeight={Math.min(6, openedMatch.rows - openedMatch.offset)} overflowY="hidden">
                  <TranscriptViewport
                    entries={[openedMatch.entry]}
                    active={[]}
                    spinner={spinner}
                    width={Math.max(1, width - 2)}
                    showFullResults
                    offset={openedMatch.offset}
                  />
                </Box>
              </Box>
            )}
          </>
        )}
        {!pinnedSideBySide && pinnedView}
        {selectionHint}
        {(activePanel || selectedEntry) && panelNotice && <Text color={theme.colors.muted} wrap="truncate-end">{panelNotice}</Text>}
        <Box display={activePanel ? "none" : "flex"} flexDirection="column" flexShrink={0}>{controls}</Box>
      </Box>
    </ThemeProvider>
    </MouseTargetContext.Provider>
  );
}

function transcriptEntryTop(node: DOMElement | null, content: DOMElement | null): number | undefined {
  let top = 0;
  for (let current = node; current?.yogaNode; current = current.parentNode ?? null) {
    if (current === content) return top;
    top += current.yogaNode.getComputedTop();
  }
  return undefined;
}

function createInitialStateWithWelcome(project: string, resumed: boolean, replay: Entry[]) {
  const workIds = new Map<number, number>();
  replay.forEach((entry, index) => {
    if (entry.kind === "work") workIds.set(entry.id, index + 2);
  });
  return {
    ...createInitialState(),
    entries: [
      { id: 1, kind: "welcome" as const, project, resumed },
      ...replay.map((entry, index) => ({
        ...entry, id: index + 2, ...(entry.workId !== undefined ? { workId: workIds.get(entry.workId) } : {}),
      })),
    ],
    nextId: 2 + replay.length,
  };
}
