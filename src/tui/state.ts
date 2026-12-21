import {
  ARG_SUMMARY_CHARS,
  HISTORY_LIMIT,
  RESULT_PREVIEW_CHARS,
  RESULT_PREVIEW_LINES,
} from "../config/constants.js";
import { addUsage, type AskQuestionRequest, type Message, type RequestMetrics, type Usage } from "../agent/types.js";
import type { CompletedTurn } from "../session.js";

export type ToolStatus = "running" | "done" | "error";

export type Entry = (
  | { id: number; kind: "welcome"; project: string; resumed: boolean }
  | { id: number; kind: "user"; text: string; imageCount?: number }
  | { id: number; kind: "assistant"; text: string }
  | { id: number; kind: "work"; elapsedMs?: number }
  | {
      id: number;
      kind: "tool";
      name: string;
      callId?: string;
      detailOnly?: boolean;
      argsSummary: string;
      command?: string;
      filePath?: string;
      status: ToolStatus;
      resultPreview?: string;
      /** Full result text, shown only when the user expands with Ctrl+O. */
      result?: string;
      preview?: string;
    }
  | {
      id: number;
      kind: "subagent";
      taskId: string;
      subagentType: string;
      description: string;
      status: ToolStatus | "cancelled";
      activity?: string;
      result?: string;
      resultPreview?: string;
    }
  | { id: number; kind: "system"; text: string }
) & { workId?: number };

export interface PendingPermission {
  requestId?: number;
  toolName: string;
  argsSummary: string;
  preview?: string;
  subagentLabel?: string;
}

export interface PendingQuestion extends AskQuestionRequest {
  options: string[];
}

export type UsageTotals = Usage;

export interface TuiState {
  /** Completed entries rendered via <Static> (terminal scrollback). */
  entries: Entry[];
  /** Current turn's entries, re-rendered live below the static region. */
  active: Entry[];
  running: boolean;
  startedAt: number | null;
  pendingPermission: PendingPermission | null;
  pendingQuestion: PendingQuestion | null;
  usage: UsageTotals;
  liveUsage?: Usage;
  requests: Record<string, RequestMetrics>;
  recentRequest?: { selection: string; metrics: RequestMetrics };
  compacting: boolean;
  nextId: number;
  /** Ghost follow-up suggestion shown in the empty input box. */
  suggestion: string | null;
  suggestionDismissed: boolean;
}

export function createInitialState(): TuiState {
  return {
    entries: [],
    active: [],
    running: false,
    startedAt: null,
    pendingPermission: null,
    pendingQuestion: null,
    usage: { promptTokens: 0, completionTokens: 0 },
    requests: {},
    compacting: false,
    nextId: 1,
    suggestion: null,
    suggestionDismissed: false,
  };
}

export type TuiAction =
  | { type: "submit"; text: string; imageCount?: number }
  | { type: "turn_start" }
  | { type: "steering_delivered"; messages: string[] }
  | { type: "stream_delta"; text: string }
  | { type: "tool_start"; name: string; argsSummary: string; callId?: string; command?: string; filePath?: string }
  | { type: "tool_preview"; preview: string }
  | { type: "tool_result"; name: string; result: string; isError: boolean; callId?: string }
  | {
      type: "permission_pending";
      requestId?: number;
      toolName: string;
      argsSummary: string;
      preview?: string;
      subagentLabel?: string;
    }
  | { type: "permission_resolved" }
  | ({ type: "question_pending" } & AskQuestionRequest)
  | { type: "question_resolved" }
  | { type: "subagent_start"; taskId: string; subagentType: string; description: string }
  | { type: "subagent_done"; taskId: string; status: "done" | "error" | "cancelled"; result?: string }
  | { type: "subagent_progress"; taskId: string; activity: string }
  | { type: "system"; text: string }
  | { type: "suggestion_set"; text: string }
  | { type: "suggestion_clear" }
  | { type: "suggestion_dismiss" }
  | { type: "turn_done"; usage: UsageTotals; interrupted?: boolean; completed?: { finalText: string; elapsedMs: number } }
  | { type: "usage_recorded"; usage: UsageTotals }
  | { type: "step_usage"; usage: UsageTotals }
  | { type: "request_metrics"; providerId: string; selectedModel: string; metrics: RequestMetrics }
  | { type: "compaction"; active: boolean; resetMetrics?: boolean }
  | { type: "turn_error"; message: string; usage?: UsageTotals }
  | { type: "load_transcript"; entries: Entry[]; nextId: number; usage?: UsageTotals }
  | { type: "clear_context" };

export function requestKey(providerId: string, model: string): string {
  return JSON.stringify([providerId, model]);
}

function previewResult(result: string): string {
  const lines = result.split("\n").slice(0, RESULT_PREVIEW_LINES);
  const text = lines.join("\n");
  return text.length > RESULT_PREVIEW_CHARS ? `${text.slice(0, RESULT_PREVIEW_CHARS)}…` : text;
}

const TOOL_ERROR_RE = /^(Error in|Permission denied|Invalid JSON|Unknown tool)\b/;

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function notificationField(text: string, tag: string): string | undefined {
  const value = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text)?.[1];
  return value === undefined ? undefined : xmlUnescape(value);
}

export function imageAttachmentLabel(count: number): string {
  return `[${count} ${count === 1 ? "image" : "images"} attached]`;
}

function foldTurnWork(entries: Entry[], final: Entry | undefined, nextId: () => number, elapsedMs?: number): Entry[] {
  const isActivity = (entry: Entry) => entry !== final &&
    (entry.kind === "assistant" || entry.kind === "tool" || entry.kind === "subagent");
  const first = entries.findIndex(isActivity);
  if (first < 0) return entries;
  const id = nextId();
  return [
    ...entries.slice(0, first),
    { id, kind: "work", elapsedMs },
    ...entries.slice(first).map((entry) => isActivity(entry) ? { ...entry, workId: id } : entry),
  ];
}

/** Replay stored session messages as transcript entries (for resume/session switching). */
export function entriesFromMessages(messages: Message[], startId = 1, completedTurns?: ReadonlyMap<number, CompletedTurn>): Entry[] {
  let id = startId;
  const out: Entry[] = [];
  const toolIndexByCall = new Map<string, number>();
  const messageOffsets: number[] = [];
  const recordedEnds = new Map<number, number>();
  for (const [end, turn] of completedTurns ?? []) recordedEnds.set(turn.fromMessage, end);
  let turnStart = 0;
  let recordedEnd = -1;

  for (const [index, msg] of messages.entries()) {
    recordedEnd = recordedEnds.get(index) ?? recordedEnd;
    messageOffsets.push(out.length);
    if (msg.role === "user" && typeof msg.content === "string") {
      const text = msg.content;
      const imageCount = Array.isArray(msg.images) ? msg.images.length : 0;
      const field = (tag: string) => notificationField(text, tag);
      if (!imageCount && text.startsWith("<task_notification>")) {
        const statusText = field("status") ?? "done";
        const summary = field("summary") ?? "";
        out.push({
          id: id++,
          kind: "subagent",
          taskId: field("task_id") ?? `task-${id}`,
          subagentType: field("subagent_type") ?? "subagent",
          description: field("description") ?? "",
          status: statusText === "error" || statusText === "cancelled" ? statusText : "done",
          result: summary,
          resultPreview: previewResult(summary),
        });
        continue;
      }
      if (!imageCount && text.startsWith("<bash_notification>") && text.endsWith("</bash_notification>")) {
        const taskId = field("task_id");
        const command = field("command");
        const status = field("status");
        if (taskId && command !== undefined && status) {
          const result = field("output") ?? "";
          out.push({
            id: id++,
            kind: "tool",
            name: "bash",
            argsSummary: `${taskId} · ${status} — ${command}`,
            command,
            status: /^exit 0(?:\s|$)/.test(status) ? "done" : "error",
            result,
            resultPreview: previewResult(result),
          });
          continue;
        }
      }
      out.push({ id: id++, kind: "user", text, ...(imageCount ? { imageCount } : {}) });
      turnStart = out.length;
    } else if (msg.role === "assistant") {
      if (typeof msg.content === "string" && msg.content) {
        out.push({ id: id++, kind: "assistant", text: msg.content });
      }
      for (const tc of msg.tool_calls ?? []) {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
        } catch {
          args = {};
        }
        toolIndexByCall.set(tc.id, out.length);
        if (tc.function.name === "delegate") {
          out.push({
            id: id++,
            kind: "subagent",
            taskId: tc.id,
            subagentType: typeof args.subagent_type === "string" ? args.subagent_type : "subagent",
            description: typeof args.description === "string" ? args.description : "",
            status: "running",
          });
        } else {
          out.push({
            id: id++,
            kind: "tool",
            name: tc.function.name,
            argsSummary: summarizeArgs(tc.function.name, args),
            ...(tc.function.name === "bash" && typeof args.command === "string" ? { command: args.command } : {}),
            ...(typeof args.path === "string" ? { filePath: args.path } : {}),
            status: "running",
          });
        }
      }
      if (completedTurns && !msg.tool_calls?.length && index >= recordedEnd) {
        const completed = completedTurns.get(index);
        const start = completed ? messageOffsets[completed.fromMessage] : turnStart;
        const final = msg.content ? out[out.length - 1] : undefined;
        const turn = out.slice(start);
        if (completed || !turn.some((entry) =>
          (entry.kind === "tool" || entry.kind === "subagent") && entry.status === "running")) {
          out.length = start;
          for (const entry of foldTurnWork(turn, final, () => id++, completed?.elapsedMs)) out.push(entry);
          toolIndexByCall.clear();
        }
        turnStart = out.length;
      }
    } else if (msg.role === "tool") {
      const content = typeof msg.content === "string" ? msg.content : "";
      const status = TOOL_ERROR_RE.test(content) ? ("error" as const) : ("done" as const);
      const idx = msg.tool_call_id ? toolIndexByCall.get(msg.tool_call_id) : undefined;
      if (idx !== undefined) {
        const e = out[idx];
        if (e.kind === "subagent") {
          out[idx] = { ...e, status, result: content, resultPreview: previewResult(content) };
        } else if (e.kind === "tool") {
          out[idx] = { ...e, status, result: content, resultPreview: previewResult(content) };
        }
      } else {
        out.push({
          id: id++,
          kind: "tool",
          name: msg.name ?? "tool",
          argsSummary: "",
          status,
          result: content,
          resultPreview: previewResult(content),
        });
      }
    }
  }
  return out;
}

function latestRunningTool(active: Entry[], callId?: string, name?: string): Extract<Entry, { kind: "tool" }> | undefined {
  for (let i = active.length - 1; i >= 0; i--) {
    const e = active[i];
    if (e.kind === "tool" && e.status === "running" &&
      (callId === undefined || e.callId === callId) && (name === undefined || e.name === name)) return e;
  }
  return undefined;
}

export function tuiReducer(state: TuiState, action: TuiAction): TuiState {
  const nextId = () => {
    const id = state.nextId;
    state = { ...state, nextId: id + 1 };
    return id;
  };

  switch (action.type) {
    case "submit": {
      const id = nextId();
      return {
        ...state,
        active: [...state.active, { id, kind: "user", text: action.text, ...(action.imageCount ? { imageCount: action.imageCount } : {}) }],
        running: true,
        startedAt: Date.now(),
        pendingQuestion: null,
        suggestion: null,
        suggestionDismissed: false,
      };
    }
    case "turn_start":
      // Notification-driven wake-up turn: running state without a user bubble.
      return {
        ...state,
        running: true,
        startedAt: Date.now(),
        pendingQuestion: null,
        suggestion: null,
        suggestionDismissed: false,
      };
    case "steering_delivered": {
      const delivered = action.messages.map((text) => ({ id: nextId(), kind: "user" as const, text }));
      return { ...state, active: [...state.active, ...delivered] };
    }
    case "suggestion_set":
      return state.running || state.suggestionDismissed
        ? state
        : { ...state, suggestion: action.text };
    case "suggestion_clear":
      return { ...state, suggestion: null };
    case "suggestion_dismiss":
      return { ...state, suggestion: null, suggestionDismissed: true };
    case "stream_delta": {
      const last = state.active[state.active.length - 1];
      if (last?.kind === "assistant") {
        const active = state.active.slice();
        active[active.length - 1] = { ...last, text: last.text + action.text };
        return { ...state, active };
      }
      const id = nextId();
      return { ...state, active: [...state.active, { id, kind: "assistant", text: action.text }] };
    }
    case "tool_start": {
      const id = nextId();
      return {
        ...state,
        active: [
          ...state.active,
          {
            id, kind: "tool", name: action.name, callId: action.callId,
            detailOnly: action.name === "delegate" || action.name === "ask_question",
            argsSummary: action.argsSummary, status: "running",
            ...(action.command === undefined ? {} : { command: action.command }),
            ...(action.filePath === undefined ? {} : { filePath: action.filePath }),
          },
        ],
      };
    }
    case "tool_preview": {
      const tool = latestRunningTool(state.active);
      if (!tool) return state;
      return {
        ...state,
        active: state.active.map((e) => (e.id === tool.id ? { ...e, preview: action.preview } : e)),
      };
    }
    case "tool_result": {
      const tool = latestRunningTool(state.active, action.callId, action.name);
      const result = {
        status: action.isError ? ("error" as const) : ("done" as const),
        resultPreview: previewResult(action.result),
        result: action.result,
      };
      if (!tool) {
        if (action.callId === undefined) return state;
        const id = nextId();
        return {
          ...state,
          active: [...state.active, {
            id, kind: "tool", name: action.name, callId: action.callId,
            detailOnly: action.name === "delegate" || action.name === "ask_question",
            argsSummary: "", ...result,
          }],
        };
      }
      return {
        ...state,
        active: state.active.map((e) => e === tool ? { ...tool, ...result } : e),
      };
    }
    case "permission_pending": {
      const tool = latestRunningTool(state.active);
      const active = tool && action.preview
        ? state.active.map((e) => (e.id === tool.id ? { ...e, preview: action.preview } : e))
        : state.active;
      return {
        ...state,
        active,
        pendingPermission: {
          toolName: action.toolName,
          requestId: action.requestId,
          argsSummary: action.argsSummary,
          preview: action.preview,
          ...(action.subagentLabel ? { subagentLabel: action.subagentLabel } : {}),
        },
      };
    }
    case "permission_resolved":
      return { ...state, pendingPermission: null };
    case "question_pending":
      return {
        ...state,
        pendingQuestion: {
          question: action.question,
          options: action.options ?? [],
          ...(action.optionsOnly ? { optionsOnly: true } : {}),
        },
      };
    case "question_resolved":
      return { ...state, pendingQuestion: null };
    case "subagent_start": {
      const id = nextId();
      return {
        ...state,
        active: [
          ...state.active,
          {
            id,
            kind: "subagent" as const,
            taskId: action.taskId,
            subagentType: action.subagentType,
            description: action.description,
            status: "running" as const,
          },
        ],
      };
    }
    case "subagent_done": {
      const update = (list: Entry[]): Entry[] =>
        list.map((e) =>
          e.kind === "subagent" && e.taskId === action.taskId
            ? {
                ...e,
                status: action.status,
                ...(action.result !== undefined
                  ? { result: action.result, resultPreview: previewResult(action.result) }
                  : {}),
              }
            : e,
        );
      const inActive = state.active.some((e) => e.kind === "subagent" && e.taskId === action.taskId);
      return inActive
        ? { ...state, active: update(state.active) }
        : { ...state, entries: update(state.entries) };
    }
    case "subagent_progress": {
      const update = (list: Entry[]): Entry[] =>
        list.map((e) =>
          e.kind === "subagent" && e.taskId === action.taskId ? { ...e, activity: action.activity } : e,
        );
      const inActive = state.active.some((e) => e.kind === "subagent" && e.taskId === action.taskId);
      return inActive
        ? { ...state, active: update(state.active) }
        : { ...state, entries: update(state.entries) };
    }
    case "system": {
      const id = nextId();
      const entry: Entry = { id, kind: "system", text: action.text };
      return state.running
        ? { ...state, active: [...state.active, entry] }
        : { ...state, entries: [...state.entries, entry] };
    }
    case "turn_done": {
      // Running background subagents stay in the live region so their
      // completion can still update the card; everything else scrolls off.
      const stillRunning = state.active.filter((e) => e.kind === "subagent" && e.status === "running");
      const finished = state.active.filter((e) => !(e.kind === "subagent" && e.status === "running"));
      const completed = action.interrupted ? undefined : action.completed;
      let turn = finished;
      if (completed) {
        const last = finished.map((entry) => entry.kind).lastIndexOf("assistant");
        const streamed = finished[last];
        let final: Entry | undefined;
        if (completed.finalText && streamed?.kind === "assistant" && streamed.text === completed.finalText) {
          final = streamed;
        } else if (completed.finalText) {
          if (streamed?.kind === "assistant" && streamed.text.endsWith(completed.finalText)) {
            const text = streamed.text.slice(0, -completed.finalText.length);
            finished[last] = { ...streamed, text };
          }
          final = { id: nextId(), kind: "assistant", text: completed.finalText };
          finished.push(final);
        }
        turn = foldTurnWork(finished, final, nextId, completed.elapsedMs);
      }
      let entries = [...state.entries, ...turn];
      if (action.interrupted) {
        entries = [...entries, { id: nextId(), kind: "system" as const, text: "Interrupted." }];
      }
      return {
        ...state,
        entries,
        active: stillRunning,
        running: false,
        startedAt: null,
        pendingPermission: null,
        pendingQuestion: null,
        usage: addUsage(state.usage, action.usage),
        liveUsage: undefined,
        suggestion: null,
        suggestionDismissed: false,
      };
    }
    case "usage_recorded":
      return { ...state, usage: addUsage(state.usage, action.usage) };
    case "step_usage":
      return {
        ...state,
        liveUsage: addUsage(state.liveUsage ?? { promptTokens: 0, completionTokens: 0 }, action.usage),
      };
    case "request_metrics":
      return {
        ...state,
        recentRequest: { selection: requestKey(action.providerId, action.selectedModel), metrics: action.metrics },
        requests: action.metrics.pending ? state.requests : {
          ...state.requests,
          [requestKey(action.providerId, action.metrics.model)]: action.metrics,
        },
      };
    case "compaction":
      return {
        ...state,
        compacting: action.active,
        ...(action.resetMetrics && { requests: {}, recentRequest: undefined }),
      };
    case "turn_error": {
      const id = nextId();
      const stillRunning = state.active.filter((e) => e.kind === "subagent" && e.status === "running");
      const finished = state.active.filter((e) => !(e.kind === "subagent" && e.status === "running"));
      return {
        ...state,
        entries: [...state.entries, ...finished, { id, kind: "system" as const, text: `Error: ${action.message}` }],
        active: stillRunning,
        running: false,
        startedAt: null,
        pendingPermission: null,
        pendingQuestion: null,
        usage: action.usage ?? state.usage,
        liveUsage: undefined,
        suggestion: null,
        suggestionDismissed: false,
      };
    }
    case "load_transcript":
      return {
        ...state,
        entries: action.entries,
        active: [],
        running: false,
        startedAt: null,
        pendingPermission: null,
        pendingQuestion: null,
        usage: action.usage ?? { promptTokens: 0, completionTokens: 0 },
        liveUsage: undefined,
        requests: {},
        recentRequest: undefined,
        nextId: action.nextId,
        suggestion: null,
        suggestionDismissed: false,
      };
    case "clear_context":
      return {
        ...state,
        active: [],
        pendingPermission: null,
        requests: {},
        recentRequest: undefined,
      };
  }
}

/** Human-readable one-line summary of a tool call for its card. */
export function summarizeArgs(name: string, args: Record<string, unknown>): string {
  const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : undefined);
  let text: string;
  switch (name) {
    case "web_search":
      text = str("query") ? `"${str("query")}"` : JSON.stringify(args);
      break;
    case "web_fetch":
      text = str("url") ?? JSON.stringify(args);
      break;
    case "bash":
      text = str("command") ?? JSON.stringify(args);
      break;
    case "read_file":
    case "write_file":
    case "edit_file":
      text = str("path") ?? JSON.stringify(args);
      break;
    case "grep":
      text = str("pattern") ? `${str("pattern")} in ${str("path") ?? "."}` : JSON.stringify(args);
      break;
    case "list_files":
      text = str("path") ?? ".";
      break;
    case "glob":
      text = str("pattern") ? `${str("pattern")} in ${str("path") ?? "."}` : JSON.stringify(args);
      break;
    case "delegate":
      text = str("subagent_type")
        ? `${str("subagent_type")}: ${str("description") ?? ""}`.trim()
        : JSON.stringify(args);
      break;
    case "ask_question":
      text = str("question") ?? JSON.stringify(args);
      break;
    case "skill":
      text = str("name") ?? JSON.stringify(args);
      break;
    case "todo":
      if (str("action") === "add") text = str("text") ?? JSON.stringify(args);
      else if (str("action") === "update") text = `#${String(args.id ?? "?")} ${str("status") ?? str("text") ?? ""}`.trim();
      else text = "list";
      break;
    default:
      text = JSON.stringify(args);
  }
  return text.length > ARG_SUMMARY_CHARS ? `${text.slice(0, ARG_SUMMARY_CHARS)}…` : text;
}

// ----- slash commands -------------------------------------------------------

export interface SlashCommand {
  name: string;
  description: string;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: "/help", description: "show help" },
  { name: "/init", description: "generate AGENTS.md for this project" },
  { name: "/theme", description: "list or switch UI theme" },
  { name: "/permissions", description: "permission mode (ask/accept-edits/yolo/plan)" },
  { name: "/thinking", description: "thinking level: off|low|medium|high (Ctrl+T cycles)" },
  { name: "/context", description: "inspect context usage or set a model's context display limit" },
  { name: "/model", description: "pick model (picker) or /model <id>" },
  { name: "/mouse", description: "toggle mouse reporting (off = terminal text selection)" },
  { name: "/mcp", description: "list MCP servers, approve/reconnect" },
  { name: "/providers", description: "search & select provider + model" },
  { name: "/sessions", description: "resume an older session" },
  { name: "/changes", description: "inspect files changed since the latest turn checkpoint" },
  { name: "/queue", description: "edit, reorder, or remove queued messages" },
  { name: "/copy", description: "copy a reply, code block, or command" },
  { name: "/pin", description: "pin a file diff or background log beside the transcript" },
  { name: "/turns", description: "jump to a conversation turn" },
  { name: "/new", description: "start a new session" },
  { name: "/scratch", description: "list/clear session scratchpad" },
  { name: "/tasks", description: "list/cancel subagents" },
  { name: "/skills", description: "list available skills" },
  { name: "/instructions", description: "view/set persistent custom instructions" },
  { name: "/remember", description: "save a lesson to project memory" },
  { name: "/memory", description: "view/forget learned memories" },
  { name: "/learning", description: "toggle self-learning for this session" },
  { name: "/learn", description: "distill/refine skills from episodes" },
  { name: "/tools", description: "list tools" },
  { name: "/usage", description: "show token usage and session cost" },
  { name: "/session", description: "show session id and file" },
  { name: "/todos", description: "show session task checklist" },
  { name: "/rewind", description: "pick and preview a rewind checkpoint" },
  { name: "/undo", description: "preview rewind to the most recent checkpoint" },
  { name: "/clear", description: "clear context for next task" },
  { name: "/compact", description: "summarize older context to free space" },
  { name: "/max", description: "step cap: /max to show, /max <n> to set, /max inf to reset" },
  { name: "/exit", description: "quit" },
];

/** Parse a /max argument: positive int caps steps; inf/unlimited/off/0 resets to unlimited. */
export function parseMaxStepsArg(arg: string): number | null {
  const a = arg.trim().toLowerCase();
  if (a === "inf" || a === "infinity" || a === "unlimited" || a === "off" || a === "0") return Infinity;
  if (!/^\d+$/.test(a)) return null;
  const n = Number(a);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function formatMaxSteps(maxSteps: number): string {
  return Number.isFinite(maxSteps) ? `${Math.floor(maxSteps)} steps per task` : "unlimited steps";
}

export function filterSlashCommands(input: string, extra: SlashCommand[] = []): SlashCommand[] {
  if (!input.startsWith("/") || /\s/.test(input)) return [];
  const q = input.toLowerCase();
  // Bare "/" shows only built-in commands; skill commands appear once the
  // user types a prefix (full skill list lives in the /skills picker).
  const all = input.length <= 1 ? SLASH_COMMANDS : [...SLASH_COMMANDS, ...extra];
  return all.filter((c) => c.name.startsWith(q));
}

/** [start, end) window of `pageSize` rows that keeps `selected` visible. */
export function windowRange(length: number, selected: number, pageSize: number): [number, number] {
  if (length <= pageSize) return [0, length];
  const start = Math.max(0, Math.min(selected - Math.floor(pageSize / 2), length - pageSize));
  return [start, start + pageSize];
}

// ----- input history --------------------------------------------------------

export interface HistoryCursor {
  /** null = editing a fresh draft; otherwise index into history. */
  index: number | null;
  /** The in-progress draft, restored when navigating past the newest entry. */
  draft: string;
}

/** Seed up-arrow history from a session's own user turns (oldest first, deduped). */
export function seedHistoryFromMessages(messages: Message[]): string[] {
  let history: string[] = [];
  for (const m of messages) {
    if (m.role !== "user" || typeof m.content !== "string") continue;
    const text = m.content.trim();
    if (!text || text.startsWith("<task_notification>") || text.startsWith("<bash_notification>")) continue;
    history = addToHistory(history, text);
  }
  return history;
}

export function addToHistory(history: string[], text: string): string[] {
  const trimmed = text.trim();
  const saved = text.includes("\n") ? text : trimmed;
  if (!trimmed || history[history.length - 1] === saved) return history;
  return [...history, saved].slice(-HISTORY_LIMIT);
}

export function historyPrevious(
  history: string[],
  cursor: HistoryCursor,
): { cursor: HistoryCursor; value: string } {
  if (!history.length) return { cursor, value: cursor.index === null ? cursor.draft : history[cursor.index] };
  const index = cursor.index === null ? history.length - 1 : Math.max(0, cursor.index - 1);
  return { cursor: { index, draft: cursor.draft }, value: history[index] };
}

export function historyNext(
  history: string[],
  cursor: HistoryCursor,
): { cursor: HistoryCursor; value: string } {
  if (cursor.index === null) return { cursor, value: cursor.draft };
  if (cursor.index < history.length - 1) {
    const index = cursor.index + 1;
    return { cursor: { index, draft: cursor.draft }, value: history[index] };
  }
  return { cursor: { index: null, draft: cursor.draft }, value: cursor.draft };
}

// ----- formatting -----------------------------------------------------------

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 999_500) return `${Math.round(n / 1000)}k`;
  if (n < 9_950_000) return `${(n / 1e6).toFixed(1)}M`;
  return `${Math.round(n / 1e6)}M`;
}

export function formatContextFill(request?: RequestMetrics, window?: number): string {
  const used = request?.promptTokens;
  const count = used === undefined ? "?" : `${request?.estimated ? "~" : ""}${formatTokens(used)}`;
  return `${count}/${window ? formatTokens(window) : "?"}`;
}

/** Whole-percent cache hit rate of prompt tokens; undefined when unreported or no prompt tokens yet. */
export function cachedPercent(promptTokens: number, cachedTokens?: number): number | undefined {
  if (cachedTokens === undefined || promptTokens <= 0) return undefined;
  return Math.round((Math.min(cachedTokens, promptTokens) / promptTokens) * 100);
}

export function formatUsageReport(usage: Usage): string {
  const cachePercent = cachedPercent(usage.cacheAccountedPromptTokens ?? usage.promptTokens, usage.cachedTokens);
  const count = (n?: number) => n === undefined ? "unreported" : n.toLocaleString("en-US");
  const cost = (n: number) => `$${n.toFixed(6)}`;
  const estimated = usage.estimatedCostUsd;
  return [
    "Session usage",
    `Input          ${count(usage.promptTokens)}`,
    `  Cache reads  ${count(usage.cachedTokens)}${cachePercent === undefined ? "" : ` (${cachePercent}% of reported input)`}`,
    `  Uncached     ${count(usage.uncachedTokens)}`,
    `  Cache writes ${count(usage.cacheCreationTokens)}`,
    `Output         ${count(usage.completionTokens)}`,
    ...(usage.costUsd === undefined ? ["Cost           unreported"] : [
      ...(estimated === undefined || estimated !== usage.costUsd ? [`Reported cost  ${cost(usage.costUsd - (estimated ?? 0))}`] : []),
      ...(estimated === undefined ? [] : [`Estimated cost ${cost(estimated)}`]),
    ]),
    ...(usage.unpricedRequests ? [`Requests without cost data  ${usage.unpricedRequests}`] : []),
  ].join("\n");
}

export function formatCost(costUsd?: number): string {
  if (costUsd === undefined) return "$-";
  return costUsd < 0.01 ? `$${costUsd.toFixed(6)}` : `$${costUsd.toFixed(4)}`;
}
