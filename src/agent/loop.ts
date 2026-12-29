import {
  addUsage,
  createCostLedger,
  priceUsage,
  type AskQuestionFn,
  type CostLedger,
  type PermissionFn,
  type PermissionDecision,
  type PermissionRequest,
  type Pricing,
  type Provider,
  type RequestMetrics,
  type Usage,
} from "./types.js";
import type { Message } from "./types.js";
import {
  ASSUMED_CONTEXT_WINDOW_TOKENS,
  AUTO_COMPACT_PROMPT_FRACTION,
  CHARS_PER_TOKEN_ESTIMATE,
  COMPACT_KEEP_RECENT_TOOL_RESULTS,
  COMPACT_OLD_TOOL_RESULT_CHARS,
  CONTEXT_BUDGET_CHARS,
  CONTEXT_CHECKPOINT_TARGET_CHARS,
  DEFAULT_MAX_STEPS,
  DENIED_ARGS_PREVIEW_CHARS,
  PROGRESS_GUARD_BLOCK_READS,
  PROGRESS_GUARD_WARN_READS,
  STEP_CONTINUE_BATCH,
  SUMMARY_KEEP_RECENT_CHARS,
  USER_CORRECTION_REMINDER_CHARS,
  USER_CORRECTION_REMINDER_COUNT,
  USER_TASK_REMINDER_CHARS,
} from "../config/constants.js";
import {
  buildSummaryPromptInstruction,
  compactionBoundary,
  estimatePromptTokens,
  makeSummaryMessage,
  mechanicalSummary,
  messageChars,
  totalChars,
} from "./compact.js";
import { DEFAULT_PERMISSION_MODE, type PermissionMode } from "../permissions.js";
import { CheckpointStore, type CheckpointMeta } from "../checkpoint.js";
import type { SubagentEvent, SubagentManager } from "../subagents/manager.js";
import { getTool, getToolDefinitions } from "../tools/registry.js";
import { repairToolArguments } from "./provider.js";
import { ZodError } from "zod";
import { resolveWithin } from "../tools/paths.js";
import type { ToolContext, ToolFilter, ToolSpec } from "../tools/registry.js";
import type { BackgroundTaskManager } from "../tools/background.js";
import type { SessionStore } from "../session.js";
import { activeTodoItems, createTodoStore, type TodoStore } from "../todo.js";
import type { DraftImage } from "../images.js";
import { prepareImageMessages } from "./imageMessages.js";
import { limitToolResultForContext, repairOrphanedToolMessages } from "./context.js";
import { isReadOnlyBashCommand } from "../tools/bash.js";
import { excerpt } from "../util.js";

const COMPACT_MARKER = "…[older content truncated for context; re-read/re-run if needed]";

/**
 * Mechanically shrink old tool results (and long old assistant turns) when
 * the conversation exceeds the char budget. Session files keep full text;
 * only the in-memory provider-bound copy is compacted. Returns count compacted.
 */
export function compactMessagesForContext(
  messages: Message[],
  budget = CONTEXT_BUDGET_CHARS,
): number {
  let total = messages.reduce((n, m) => n + messageChars(m), 0);
  if (total <= budget) return 0;
  let compacted = 0;

  const toolIdxs = messages.flatMap((m, i) => (m.role === "tool" ? [i] : []));
  const keep = new Set(toolIdxs.slice(-COMPACT_KEEP_RECENT_TOOL_RESULTS));
  for (const idx of toolIdxs) {
    if (total <= budget) break;
    if (keep.has(idx)) continue;
    const m = messages[idx];
    if (typeof m.content !== "string" || m.content.length <= COMPACT_OLD_TOOL_RESULT_CHARS) continue;
    if (m.content.includes(COMPACT_MARKER)) continue;
    const trimmed = `${m.content.slice(0, COMPACT_OLD_TOOL_RESULT_CHARS)}\n${COMPACT_MARKER}`;
    total -= m.content.length - trimmed.length;
    messages[idx] = { ...m, content: trimmed };
    compacted++;
  }

  if (total > budget) {
    const assistantIdxs = messages.flatMap((m, i) => (m.role === "assistant" ? [i] : []));
    const keepA = new Set(assistantIdxs.slice(-2));
    for (const idx of assistantIdxs) {
      if (total <= budget) break;
      if (keepA.has(idx)) continue;
      const m = messages[idx];
      if (typeof m.content !== "string" || m.content.length <= 2000) continue;
      if (m.content.includes(COMPACT_MARKER)) continue;
      const trimmed = `${m.content.slice(0, 2000)}\n${COMPACT_MARKER}`;
      total -= m.content.length - trimmed.length;
      messages[idx] = { ...m, content: trimmed };
      compacted++;
    }
  }
  return compacted;
}

export interface CompactResult {
  /** Messages after compaction (no system message). */
  messages: Message[];
  /** Chars dropped from the request. */
  savedChars: number;
  /** True when the summary came from the model. */
  summarized: boolean;
  modelResponded: boolean;
  usage?: Usage;
}

/**
 * Replace everything before the recent tail with one summary message. The
 * model summarizes when available (callers may abort/timeout-guard it);
 * falls back to a mechanical extract. `keepRecentChars` bounds the verbatim tail.
 */
export async function compactConversation(
  messages: readonly Message[],
  opts: {
    provider?: Provider;
    model?: string;
    signal?: AbortSignal;
    keepRecentChars?: number;
  } = {},
): Promise<CompactResult> {
  const boundary = compactionBoundary(messages, opts.keepRecentChars ?? SUMMARY_KEEP_RECENT_CHARS);
  const span = messages.slice(0, boundary);
  const tail = messages.slice(boundary);
  const beforeChars = totalChars(messages);
  let summary = "";
  let usage: Usage | undefined;
  let modelResponded = false;
  if (opts.provider && opts.model && span.length) {
    try {
      const res = await opts.provider.stream(
        opts.model,
        [
          { role: "system", content: buildSummaryPromptInstruction() },
          ...span.map((m) => ({ ...m })),
          { role: "user", content: "Summarize the preceding conversation." },
        ],
        [],
        () => {},
        opts.signal,
      );
      usage = res.usage;
      modelResponded = true;
      summary = res.content.trim();
    } catch {
      summary = "";
    }
  }
  const summarized = Boolean(summary);
  const out = span.length ? [makeSummaryMessage(summary || mechanicalSummary(span)), ...tail] : [...tail];
  return { messages: out, savedChars: Math.max(0, beforeChars - totalChars(out)), summarized, modelResponded, usage };
}

interface CallTracker {
  lastKey: string | null;
  count: number;
  /** Recent call keys (oldest first, capped) for cycle detection. */
  recent: string[];
  /** Mutating calls per target file this turn, for thrash detection. */
  fileEdits: Map<string, number>;
}

const READ_ONLY_TOOLS = new Set(["read_file", "list_files", "glob", "grep", "web_search", "web_fetch", "diagnostics", "subagent_status"]);
const MUTATING_TOOLS = new Set(["write_file", "edit_file", "multi_edit_file", "bash"]);
export const SMALL_MODEL_CONTEXT_CHARS = 60_000;
/** Heuristic small-model detection for harness profiles (env BIGO_SMALL_MODEL=1 forces it). */
export function isSmallModel(model: string): boolean {
  if (process.env.BIGO_SMALL_MODEL === "1") return true;
  if (process.env.BIGO_SMALL_MODEL === "0") return false;
  return /(?:^|[-_/])(?:[0-9]+(?:\.[0-9]+)?b)(?:[-_]|$)|qwen[0-9.]*-coder-(?:7b|14b)|llama[-_ ]?(?:3|3\.1|3\.2)[-_ ]?8b|gemma[-_ ]?(?:2|3)[-_ ]?(?:2b|4b|9b|12b)|phi[-_ ]?(?:mini|small|3|4)/i.test(model);
}

const VERIFY_BASH_RE = /(?:\b(?:npm|yarn|pnpm|bun)\s+(?:run\s+\S+|test\b)|\b(?:vitest|jest|pytest|py\.test|tsc|go\s+test|cargo\s+test|make\s+\S*(?:test|check|lint)\S*|nox|tox)\b|\b(?:test|typecheck|check|lint)\s*(?:$|[;&|]))/;

interface VerifyTracker {
  mutationsSinceVerify: number;
  gateNudges: number;
  changedFiles: Set<string>;
}

function verificationPassed(name: string, cmd: string | undefined, output: string): boolean {
  if (name === "diagnostics") return !/: error TS\d+:/.test(output);
  if (name === "bash" && typeof cmd === "string" && VERIFY_BASH_RE.test(cmd)) return /\[exit 0\]/.test(output);
  return false;
}

interface ProgressTracker {
  readsSinceMutation: number;
  seenReads: Map<string, number>;
  active: boolean;
}

function readKey(validated: unknown, cwd: string): string {
  const v = validated as { path?: unknown; offset?: unknown; limit?: unknown };
  let target = typeof v.path === "string" ? v.path : "";
  try {
    target = resolveWithin(cwd, target);
  } catch {
    /* keep raw path */
  }
  return `${target}|${v.offset ?? ""}|${v.limit ?? ""}`;
}

export interface RunAgentOptions {
  provider: Provider;
  model: string;
  cwd: string;
  task: string;
  images?: readonly DraftImage[];
  systemPrompt: string;
  /** Fresh todo and scratchpad context for each request. Never persisted or cached. */
  getVolatileSection?: () => string;
  memorySnapshot?: string;
  history?: Message[];
  /** Step cap for this run; undefined, 0, or Infinity = unlimited. */
  maxSteps?: number;
  /** Stop (without executing pending tools) once estimated spend exceeds this USD budget. */
  maxCostUsd?: number;
  /** Shared spend ledger; parents pass theirs to children so --max-cost covers delegated calls. */
  costLedger?: CostLedger;
  pricing?: Pricing;
  /** Model context window in tokens; auto-compaction fires at AUTO_COMPACT_PROMPT_FRACTION of it. Undefined = legacy char budget. */
  contextWindowTokens?: number;
  /** Provider-reported prompt tokens for this history (previous turn); when set, the 80% gate uses it instead of the chars/4 estimate. */
  lastPromptTokens?: number;
  permission: PermissionFn;
  askQuestion?: AskQuestionFn;
  confirmContinuation?: AskQuestionFn;
  signal?: AbortSignal;
  /** Queued user steering messages typed while this run is in flight; drained at step boundaries (main agent only). */
  getSteeringMessages?: () => Message[];
  session?: SessionStore;
  /** Absolute per-session scratchpad directory (defaults to the session's, when present). */
  scratchDir?: string;
  /** Owns bash processes; completed background tasks notify at step boundaries (main agent only). */
  backgroundTasks?: BackgroundTaskManager;
  recordSession?: boolean;
  /** Restrict this run to these tools (subagents). */
  allowedTools?: ReadonlySet<string>;
  scopedTools?: readonly ToolSpec[];
  /** 0 = main agent, 1 = subagent (cannot delegate further). */
  agentDepth?: number;
  subagentManager?: SubagentManager;
  getProvider?: (providerId: string) => Provider;
  providerId?: string;
  permissionMode?: PermissionMode;
  /** Block the final answer after mutations until a verification passes after the last change (main agent). */
  requireVerification?: boolean;
  /** Small-model profile: low temperature, sequential tool calls, context-size warning. Defaults to isSmallModel(model). */
  smallModel?: boolean;
  onSubagentEvent?: (event: SubagentEvent) => void;
  /** Absolute paths read/written this session (enforces read-before-edit). */
  readFiles?: Set<string>;
  todos?: TodoStore;
  /** File checkpoint store (defaults to the session's store; subagents share the parent's). */
  checkpoints?: CheckpointStore;
  /** Parent-supplied capture callback (subagents only; depth >= 1). */
  captureForCheckpoint?: (toolName: string, validated: unknown, cwd: string) => void;
  onText?: (delta: string) => void;
  /** Fired after each provider step with that step's usage (live ctx meter). */
  onStepUsage?: (usage: Usage) => void;
  onRequestMetrics?: (metrics: RequestMetrics) => void;
  onCompaction?: (active: boolean) => void;
  onImageWarning?: (message: string) => void;
  onToolCall?: (name: string, args: Record<string, unknown>, callId: string, subagentId?: string) => void;
  onToolResult?: (name: string, result: string, isError: boolean, callId: string, subagentId?: string) => void;
  reportSubagentTools?: boolean;
}

export interface RunAgentResult {
  completed?: boolean;
  text: string;
  steps: number;
  usage: Usage;
  /** Total estimated/reported spend in USD, if known. */
  costUsd?: number;
  interrupted?: boolean;
  stoppedAtStepLimit?: boolean;
  finishReason?: string;
  /** Full message list for this run (used to resume subagents later). */
  messages: Message[];
  /** Turn-local messages, excluding prior history even after compaction. */
  turnMessages: Message[];
  /** Direct user text for this turn, including steering messages. */
  userInputs: string[];
  /** Prompt tokens of the last provider request (ctx meter). */
  lastPromptTokens?: number;
}

function toolFilter(opts: RunAgentOptions): ToolFilter {
  return { allowedTools: opts.allowedTools, agentDepth: opts.agentDepth ?? 0, scopedTools: opts.scopedTools };
}

/**
 * The harness loop: stream the model, execute any tool calls, feed results
 * back, repeat until the model answers with plain text or steps run out.
 * Tool failures are returned as observations so the model can recover.
 */
export async function runAgent(opts: RunAgentOptions): Promise<RunAgentResult> {
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  // 0 / negative / NaN all mean unlimited; batch grants use a sane default.
  const stepBatch = Number.isFinite(maxSteps) && maxSteps > 0 ? Math.floor(maxSteps) : STEP_CONTINUE_BATCH;
  const ledger = opts.costLedger ?? createCostLedger(opts.maxCostUsd);
  if (!opts.costLedger) opts = { ...opts, costLedger: ledger };
  const filter = toolFilter(opts);
  const tools = getToolDefinitions(filter);
  const session = opts.recordSession === false ? undefined : opts.session;
  if (opts.images?.length && !session) throw new Error("A saved session is required to send images.");
  const history = opts.history ?? opts.session?.loadContextMessages() ?? [];
  const startTranscriptCount = session && (opts.agentDepth ?? 0) === 0 ? session.loadMessages().length : undefined;
  // Empty task = notification-driven wake-up turn: context already carries the trigger.
  const userMessage: Message | undefined = opts.task.trim() || opts.images?.length
    ? (session?.appendUserMessage(opts.task, opts.images) ?? { role: "user", content: opts.task })
    : undefined;
  const messages: Message[] = [
    { role: "system", content: opts.systemPrompt },
    ...repairOrphanedToolMessages(history.map(limitToolResultForContext)),
    ...(userMessage ? [userMessage] : []),
  ];
  let turnStart = messages.length - (userMessage ? 1 : 0);
  let latestUserMessage = userMessage;
  const userInputs = opts.task.trim() ? [opts.task] : [];

  let usage: Usage = { promptTokens: 0, completionTokens: 0 };
  let lastPromptTokens: number | undefined;
  // Set when the turn settles: capture stops so late background subagents
  // can't resurrect a pruned/finished parent checkpoint. Declared here so
  // `result` (every exit path) can flip it.
  let captureLive = true;
  const result = (text: string, steps: number, interrupted = false): RunAgentResult => {
    captureLive = false;
    return {
      text,
      steps,
      usage,
      costUsd: usage.costUsd,
      ...(interrupted ? { interrupted: true } : {}),
      ...(lastPromptTokens !== undefined ? { lastPromptTokens } : {}),
      messages: [...messages],
      turnMessages: messages.slice(turnStart),
      userInputs: [...userInputs],
    };
  };
  let lastText = "";
  const budgetStopText = () =>
    `${lastText}\n[stopped: cost budget $${ledger.maxCostUsd} exceeded ($${ledger.spendUsd.toFixed(6)} spent)]`.trim();
  const callTracker: CallTracker = { lastKey: null, count: 0, recent: [], fileEdits: new Map() };
  const progress: ProgressTracker = {
    readsSinceMutation: 0,
    seenReads: new Map(),
    active:
      (opts.permissionMode ?? DEFAULT_PERMISSION_MODE) !== "plan" &&
      (opts.agentDepth ?? 0) === 0 &&
      tools.some((t) => MUTATING_TOOLS.has(t.function.name)),
  };
  const verify: VerifyTracker = { mutationsSinceVerify: 0, gateNudges: 0, changedFiles: new Set() };
  let contextWindowTokens = opts.contextWindowTokens && opts.contextWindowTokens > 0 ? opts.contextWindowTokens : undefined;
  let autoCompactChars = contextWindowTokens ? contextWindowTokens * AUTO_COMPACT_PROMPT_FRACTION * CHARS_PER_TOKEN_ESTIMATE : CONTEXT_BUDGET_CHARS * AUTO_COMPACT_PROMPT_FRACTION;
  let trimChars = contextWindowTokens ? autoCompactChars : CONTEXT_BUDGET_CHARS;
  let trimTargetChars = contextWindowTokens ? trimChars * 0.75 : CONTEXT_CHECKPOINT_TARGET_CHARS;
  let reportedPromptTokens = opts.lastPromptTokens && opts.lastPromptTokens > 0 ? opts.lastPromptTokens : session?.lastReportedPromptTokens();
  // Callers may omit the window (TUI catalog not loaded yet, subagents, evals); resolve it from the provider before ever falling back to the legacy budget.
  let windowResolved = contextWindowTokens !== undefined;
  const resolveContextWindow = async (): Promise<void> => {
    if (windowResolved) return;
    windowResolved = true;
    // Providers without listModels (fake/test/eval wrappers) keep the legacy budget so
    // deliberate small-fixture compaction still works. Real providers expose listModels:
    // if it yields no window (or throws), assume a conservative window instead of letting
    // the tiny legacy budget compact a large-window model at a few percent fill.
    if (typeof opts.provider.listModels !== "function") return;
    let found: number | undefined;
    try {
      found = (await opts.provider.listModels())?.find((m) => m.id === opts.model)?.contextLength;
    } catch {
      found = undefined;
    }
    const effective = found && found > 0 ? found : ASSUMED_CONTEXT_WINDOW_TOKENS;
    contextWindowTokens = effective;
    opts.contextWindowTokens = effective;
    autoCompactChars = effective * AUTO_COMPACT_PROMPT_FRACTION * CHARS_PER_TOKEN_ESTIMATE;
    trimChars = autoCompactChars;
    trimTargetChars = trimChars * 0.75;
  };
  const smallModel = opts.smallModel ?? isSmallModel(opts.model);
  if (smallModel) opts.provider.setTemperature?.(0.2);
  let smallContextWarned = false;
  let truncationNudges = 0;
  let previousImageWarning = "";
  let stepLimit = Number.isFinite(maxSteps) && maxSteps > 0 ? Math.floor(maxSteps) : Infinity;

  // One file checkpoint per user turn: the meta is minted up front but only
  // persisted on the first mutation, so a read-only or denied turn leaves no
  // snapshot behind. Subagents capture into the same turn checkpoint via the
  // parent's callback, so /rewind undoes their writes too.
  const checkpointStore =
    opts.checkpoints ?? (session ? new CheckpointStore(session.id, session.sessionsDir) : undefined);
  let turnCheckpoint: CheckpointMeta | null = null;
  if (checkpointStore && (opts.agentDepth ?? 0) === 0) {
    turnCheckpoint = checkpointStore.newTurn(
      opts.task,
      "",
      history.length,
      opts.session?.clearEpoch() ?? 0,
      startTranscriptCount,
    );
  }
  const ownCapture = (toolName: string, validated: unknown, cwd: string): void => {
    if (!captureLive || !turnCheckpoint || !checkpointStore) return;
    try {
      const spec = getTool(toolName, filter);
      if (!spec?.checkpointPaths) return;
      const filesBefore = turnCheckpoint.files.length;
      const wasBash = turnCheckpoint.isBash === true;
      const rels = spec.checkpointPaths(validated as never, { cwd } as never);
      if (toolName === "bash") {
        if (checkpointStore.captureTree(turnCheckpoint, cwd)) {
          turnCheckpoint.bashCommand = (validated as { command?: string }).command;
        }
      } else {
        for (const rel of rels) checkpointStore.captureFile(turnCheckpoint, cwd, rel);
      }
      // Persist only when something was actually captured this call.
      if (turnCheckpoint.files.length > filesBefore || turnCheckpoint.isBash !== wasBash) {
        if (!turnCheckpoint.tool) turnCheckpoint.tool = toolName;
        checkpointStore.save(turnCheckpoint);
      }
    } catch {
      // best-effort: never let checkpointing break the tool call
    }
  };
  // Depth-0 runs capture via ownCapture; subagents (depth >= 1) delegate to
  // the parent-supplied callback so their writes join the parent's turn.
  const captureForCheckpoint = (toolName: string, validated: unknown, toolCtx: { cwd: string }): void => {
    if ((opts.agentDepth ?? 0) >= 1) {
      opts.captureForCheckpoint?.(toolName, validated, toolCtx.cwd);
      return;
    }
    ownCapture(toolName, validated, toolCtx.cwd);
  };

  for (let step = 1; step <= stepLimit; step++) {
    if (opts.signal?.aborted) {
      return result(`${lastText}\n[interrupted]`.trim(), step - 1, true);
    }
    if (ledger.exceeded()) {
      return result(budgetStopText(), step - 1);
    }
    // Deliver finished background-subagent results into the parent context.
    if ((opts.agentDepth ?? 0) === 0 && opts.subagentManager) {
      for (const note of opts.subagentManager.drainNotifications()) {
        const m: Message = { role: "user", content: note };
        messages.push(m);
        session?.appendMessage(m);
      }
    }
    // Deliver completed background-bash notifications into the parent context.
    if ((opts.agentDepth ?? 0) === 0 && opts.backgroundTasks) {
      for (const note of opts.backgroundTasks.drainNotifications()) {
        const m: Message = { role: "user", content: note };
        messages.push(m);
        session?.appendMessage(m);
      }
    }
    // Deliver steering messages the user typed while this run was in flight.
    if ((opts.agentDepth ?? 0) === 0 && opts.getSteeringMessages) {
      const previousInputCount = userInputs.length;
      for (const m of opts.getSteeringMessages()) {
        messages.push(m);
        session?.appendMessage(m);
        if (m.role === "user" && m.content?.trim()) {
          latestUserMessage = m;
          userInputs.push(m.content);
        }
      }
      if (userInputs.length > previousInputCount) {
        callTracker.lastKey = null;
        callTracker.count = 0;
        callTracker.recent = [];
        callTracker.fileEdits.clear();
        progress.readsSinceMutation = 0;
        progress.seenReads.clear();
      }
    }
    // Turn-boundary auto-compaction: only at step 1 (no pending tool calls),
    // summarizing history into one pinned message instead of mutating old
    // bytes mid-conversation (which destroys prefix-cache hits downstream).
    const promptEstimate = estimatePromptTokens(messages);
    if (
      step === 1 &&
      (reportedPromptTokens !== undefined || promptEstimate * CHARS_PER_TOKEN_ESTIMATE > autoCompactChars)
    ) {
      await resolveContextWindow();
      const overAutoCompact = reportedPromptTokens !== undefined
        ? contextWindowTokens !== undefined && reportedPromptTokens > contextWindowTokens * AUTO_COMPACT_PROMPT_FRACTION
        : promptEstimate * CHARS_PER_TOKEN_ESTIMATE > autoCompactChars;
      if (overAutoCompact) {
      const historyOnly = messages.slice(1, turnStart);
      const active = messages.slice(turnStart);
      const keepRecentChars = Math.max(0, (contextWindowTokens ? contextWindowTokens * CHARS_PER_TOKEN_ESTIMATE * (1 - AUTO_COMPACT_PROMPT_FRACTION) : SUMMARY_KEEP_RECENT_CHARS) - totalChars(active));
      const boundary = compactionBoundary(historyOnly, keepRecentChars);
      if (boundary > 0) {
        opts.onCompaction?.(true);
        const compacted = await compactConversation(historyOnly, {
          provider: opts.provider,
          model: opts.model,
          signal: opts.signal,
          keepRecentChars,
        }).finally(() => opts.onCompaction?.(false));
        if (opts.signal?.aborted) return result(`${lastText}\n[interrupted]`.trim(), step - 1, true);
        if (compacted.modelResponded) {
          const priced = priceUsage(compacted.usage, opts.pricing);
          usage = addUsage(usage, priced);
          ledger.record(priced);
          opts.onStepUsage?.(priced);
          session?.appendUsage(priced);
        }
        session?.appendCompaction(boundary, compacted.messages[0], [...compacted.messages.slice(1), ...active]);
        messages.splice(1, turnStart - 1, ...compacted.messages);
        turnStart = messages.length - active.length;
        if (ledger.exceeded()) return result(budgetStopText(), step - 1);
      }
      }
    }
    if (totalChars(messages) > trimChars) await resolveContextWindow();
    const overTrim = reportedPromptTokens !== undefined
      ? contextWindowTokens !== undefined && reportedPromptTokens > contextWindowTokens * AUTO_COMPACT_PROMPT_FRACTION
      : totalChars(messages) > trimChars;
    if (overTrim) {
      const before = session ? messages.slice(1) : undefined;
      if (compactMessagesForContext(messages, trimTargetChars) && before) {
        session?.appendContextCheckpoint(before, messages.slice(1));
      }
    }
    // Keep reminders outside persisted history and the rolling cache breakpoint.
    const volatile = opts.getVolatileSection?.().trim();
    const reminder = userInputs.length && (step > 1 || latestUserMessage !== messages.at(-1))
      ? [
          "Current user instructions from this turn, in chronological order. Apply newer corrections where they conflict and keep the other requirements.",
          JSON.stringify([
            excerpt(userInputs[0], USER_TASK_REMINDER_CHARS),
            ...userInputs.slice(Math.max(1, userInputs.length - USER_CORRECTION_REMINDER_COUNT))
              .map((text) => excerpt(text, USER_CORRECTION_REMINDER_CHARS)),
          ]),
        ].join("\n")
      : "";
    const tail = [volatile && `Harness state for reference:\n${volatile}`, reminder].filter(Boolean).join("\n\n");
    const requestMessages: Message[] = tail
      ? [...messages, { role: "user" as const, content: tail }]
      : messages;
    const { outgoing, missing, omitted } = prepareImageMessages(requestMessages, opts.session);
    // Rolling breakpoint on the last persisted message so prefix caching
    // covers system + tools + history; the trailing reminder stays uncached.
    if (outgoing.length > 1) {
      const historyIdx = tail ? outgoing.length - 2 : outgoing.length - 1;
      if (historyIdx > 0) outgoing[historyIdx] = { ...outgoing[historyIdx], cacheBreakpoint: true };
    }
    const warning = [
      missing && `Unavailable image attachments: ${missing}.`,
      omitted && `Older image attachments skipped to fit the request limit: ${omitted}.`,
    ].filter(Boolean).join(" ");
    if (warning && warning !== previousImageWarning) opts.onImageWarning?.(warning);
    previousImageWarning = warning;
    const estimated = opts.onRequestMetrics && !outgoing.some((message) => message.imageUrls?.length)
      ? estimatePromptTokens(outgoing) + Math.ceil(JSON.stringify(tools).length / CHARS_PER_TOKEN_ESTIMATE)
      : undefined;
    opts.onRequestMetrics?.({ model: opts.model, promptTokens: estimated, estimated: estimated !== undefined, pending: true });
    let response;
    try {
      if (smallModel && !smallContextWarned && totalChars(messages) > SMALL_MODEL_CONTEXT_CHARS) {
        smallContextWarned = true;
        const m: Message = { role: "user", content: "[small-model context] Context is large for a small model — prefer finishing the current step and verifying over starting new exploration. Re-read only the files you are about to edit." };
        messages.push(m); session?.appendMessage(m);
      }
      response = await opts.provider.stream(opts.model, outgoing, tools, opts.onText ?? (() => {}), opts.signal);
    } catch (err) {
      if (opts.signal?.aborted) return result(`${lastText}\n[interrupted]`.trim(), step, true);
      throw err;
    }
    const actualModel = response.model ?? opts.model;
    lastPromptTokens = response.usage?.lastPromptTokens ?? (response.usage?.promptTokens || undefined);
    if (lastPromptTokens !== undefined) { reportedPromptTokens = lastPromptTokens; opts.lastPromptTokens = lastPromptTokens; }
    opts.onRequestMetrics?.({
      model: actualModel,
      promptTokens: lastPromptTokens ?? estimated,
      estimated: lastPromptTokens === undefined && estimated !== undefined,
      cachedTokens: response.usage?.cachedTokens,
      cacheCreationTokens: response.usage?.cacheCreationTokens,
      thinking: response.thinking,
    });
    const pricing = actualModel === opts.model ? opts.pricing
      : response.usage && response.usage.costUsd === undefined
        ? await opts.provider.getPricing?.(actualModel).catch(() => undefined)
        : undefined;
    const stepUsage = priceUsage(response.usage, pricing);
    usage = addUsage(usage, stepUsage);
    ledger.record(stepUsage);
    opts.onStepUsage?.({ ...stepUsage, lastPromptTokens });
    session?.appendUsage(lastPromptTokens !== undefined ? { ...stepUsage, lastPromptTokens } : stepUsage);
    lastText = response.content;

    const assistant: Message = {
      role: "assistant",
      content: response.content || null,
      ...(response.toolCalls.length ? { tool_calls: response.toolCalls } : {}),
    };
    messages.push(assistant);
    session?.appendMessage(assistant);

    if (ledger.exceeded()) {
      // Answer every skipped call so the next request keeps call/result pairing.
      for (const call of response.toolCalls) {
        const skipped: Message = {
          role: "tool",
          content: `[skipped: cost budget ${ledger.maxCostUsd} exceeded before this call ran]`,
          tool_call_id: call.id,
          name: call.function.name,
        };
        messages.push(limitToolResultForContext(skipped));
        session?.appendMessage(skipped);
      }
      return result(
        `${lastText}\n[stopped: cost budget $${ledger.maxCostUsd} exceeded ($${ledger.spendUsd.toFixed(6)} spent); pending tool calls not executed]`.trim(),
        step,
      );
    }

    if (response.toolCalls.length === 0 && response.finishReason === "length" && truncationNudges < 2 && !opts.signal?.aborted) {
      // Output was cut off mid-answer: a truncated final answer must not
      // pass as completion. Ask the model to continue where it left off.
      truncationNudges++;
      const m: Message = { role: "user", content: "[truncated] Your previous reply was cut off at the output limit. Continue exactly where you left off — do not repeat content already sent. If you were mid tool-call, re-emit it complete and valid." };
      messages.push(m);
      session?.appendMessage(m);
      step--;
      continue;
    }

    if (response.toolCalls.length === 0) {
      // Background results still in flight (or landed during the final model
      // call): collect them, inject, and let the model synthesize instead of
      // ending the turn early.
      if ((opts.agentDepth ?? 0) === 0 && opts.subagentManager) {
        let notes = opts.subagentManager.drainNotifications();
        if (!notes.length && opts.subagentManager.hasRunningBackground()) {
          notes = await opts.subagentManager.waitForNextNotification(opts.signal);
        }
        if (opts.signal?.aborted) {
          return result(`${lastText}\n[interrupted]`.trim(), step, true);
        }
        if (notes.length) {
          for (const note of notes) {
            const m: Message = { role: "user", content: note };
            messages.push(m);
            session?.appendMessage(m);
          }
          step--; // notification rounds don't consume the step budget
          continue;
        }
      }
      if (
        opts.requireVerification &&
        (opts.agentDepth ?? 0) === 0 &&
        verify.mutationsSinceVerify > 0 &&
        verify.gateNudges < 2
      ) {
        verify.gateNudges++;
        const m: Message = {
          role: "user",
          content:
            "[completion gate] You changed files this turn but no verification has passed since the last change. " +
            "Run `diagnostics`, or the project's test/typecheck command via bash (e.g. `npm run typecheck`, `npm test`), and fix any failures before giving a final answer. Do not claim completion from memory — check the world.",
        };
        messages.push(m);
        session?.appendMessage(m);
        step--; // gate round doesn't consume the step budget
        continue;
      }
      const unverified =
        opts.requireVerification && (opts.agentDepth ?? 0) === 0 && verify.mutationsSinceVerify > 0
          ? `${lastText}\n[completion gate: ${verify.mutationsSinceVerify} change(s) this turn were never verified by a passing diagnostics/test run]`
          : lastText;
      let triangulated = unverified;
      if ((opts.agentDepth ?? 0) === 0 && opts.todos && opts.todos.items.length) {
        const active = activeTodoItems(opts.todos);
        const changed = [...verify.changedFiles];
        const notes: string[] = [];
        if (active.length) notes.push(`${active.length} todo(s) still active (${active.map((i) => i.text).join("; ")})`);
        if (changed.length && !opts.todos.items.some((i) => i.status === "completed")) notes.push(`changed files: ${changed.join(", ")} but no todo marked completed`);
        if (!changed.length && opts.todos.items.every((i) => i.status === "completed" || i.status === "cancelled")) notes.push("all todos completed/cancelled but no files changed this turn (bash-only work?)");
        if (notes.length) triangulated = `${triangulated}\n[plan triangulation: ${notes.join("; ")}]`;
      }
      return { ...result(triangulated, step), completed: true, finishReason: response.finishReason };
    }

    // Parallel-safe calls (reads, web, delegate) run concurrently in batches;
    // mutating tools stay sequential and in order.
    let callIndex = 0;
    while (callIndex < response.toolCalls.length) {
      const call = response.toolCalls[callIndex];
      const spec = getTool(call.function.name, filter);
      const pushResult = (tc: (typeof response.toolCalls)[number], content: string) => {
        const toolMessage: Message = {
          role: "tool",
          content,
          tool_call_id: tc.id,
          name: tc.function.name,
        };
        messages.push(limitToolResultForContext(toolMessage));
        session?.appendMessage(toolMessage);
      };
      if (spec?.parallelSafe && !smallModel) {
        const group = [call];
        let j = callIndex + 1;
        while (
          j < response.toolCalls.length &&
          getTool(response.toolCalls[j].function.name, filter)?.parallelSafe
        ) {
          group.push(response.toolCalls[j]);
          j++;
        }
        const results = await Promise.all(
          group.map((c) => executeToolCall(c.function.arguments, c.function.name, c.id, opts, callTracker, progress, captureForCheckpoint, verify)),
        );
        results.forEach((r, k) => pushResult(group[k], r.content));
        callIndex = j;
      } else {
        const r = await executeToolCall(call.function.arguments, call.function.name, call.id, opts, callTracker, progress, captureForCheckpoint, verify);
        pushResult(call, r.content);
        callIndex++;
      }
    }

    if (opts.signal?.aborted) return result(`${lastText}\n[interrupted]`.trim(), step, true);
    if (step + 1 <= stepLimit || !opts.confirmContinuation) continue;

    const answer = await opts.confirmContinuation({
      question: `BigO has reached ${step} steps and is still working. Check its progress. Continue?`,
      options: ["No", "Yes"],
      optionsOnly: true,
    });
    if (opts.signal?.aborted) return result(`${lastText}\n[interrupted]`.trim(), step, true);
    if (answer !== "Yes") break;
    stepLimit += stepBatch;
  }

  if ((opts.agentDepth ?? 0) === 0) opts.subagentManager?.cancelAll();
  return {
    ...result(`${lastText}\n[stopped: max steps (${stepLimit}) reached]`, stepLimit),
    stoppedAtStepLimit: true,
  };
}

/** Human-readable, actionable schema error (instead of a raw Zod JSON dump). */
export function formatInvalidArgs(name: string, err: unknown): string {
  if (err instanceof ZodError) {
    const detail = err.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    return `Invalid arguments for ${name}: ${detail}. Retry with corrected arguments matching the tool schema; do not guess missing values — ask the user if needed.`;
  }
  return `Error in ${name}: ${(err as Error).message}`;
}

async function requestPermission(opts: RunAgentOptions, request: PermissionRequest): Promise<PermissionDecision> {
  const { signal } = opts;
  if (!signal) return opts.permission(request);
  if (signal.aborted) return false;

  let onAbort: () => void;
  const aborted = new Promise<false>((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([aborted, opts.permission({ ...request, signal })]);
  } catch (err) {
    if (signal.aborted) return false;
    throw err;
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
}

async function executeToolCall(
  rawArgs: string,
  name: string,
  callId: string,
  opts: RunAgentOptions,
  tracker: CallTracker | undefined,
  prog: ProgressTracker | undefined,
  captureForCheckpoint?: (toolName: string, validated: unknown, toolCtx: { cwd: string }) => void,
  verify?: VerifyTracker,
): Promise<{ content: string; isError: boolean }> {
  const done = (content: string, isError: boolean) => {
    opts.onToolResult?.(name, content, isError, callId);
    return { content, isError };
  };

  if (opts.signal?.aborted) return done("[interrupted]", true);
  if (opts.costLedger?.exceeded()) {
    return done(`[skipped: cost budget $${opts.costLedger.maxCostUsd} exceeded before this call ran]`, true);
  }
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(rawArgs || "{}");
  } catch {
    try {
      args = JSON.parse(repairToolArguments(rawArgs || "{}"));
    } catch (err) {
      return done(`Invalid JSON arguments for ${name}: ${(err as Error).message}. Emit valid JSON only (double quotes, no fences, no trailing commas) and retry.`, true);
    }
  }

  const filter = toolFilter(opts);
  const tool = getTool(name, filter);
  if (!tool) {
    return done(
      `Unknown tool: ${name}. Available: ${getToolDefinitions(filter).map((t) => t.function.name).join(", ")}`,
      true,
    );
  }

  if (tracker) {
    const key = `${name}:${rawArgs}`;
    if (key === tracker.lastKey) tracker.count++;
    else {
      tracker.lastKey = key;
      tracker.count = 1;
    }
    tracker.recent.push(key);
    if (tracker.recent.length > 12) tracker.recent.shift();
    if (tracker.count >= 3) {
      return done(
        `Doom loop detected: identical ${name} call repeated 3 times. Change approach — read the previous error, or use a different tool or arguments.`,
        true,
      );
    }
    // Alternating / cyclic repetition (A-B-A-B, A-B-C-A-B-C, ...) never
    // trips the consecutive counter above, so check the recent window.
    const r = tracker.recent;
    for (const period of [2, 3]) {
      const need = period * 2;
      if (r.length < need) continue;
      const tail = r.slice(-need);
      const cycle = tail.slice(0, period);
      if (new Set(cycle).size === period && tail.every((k, i) => k === cycle[i % period])) {
        return done(
          `Doom loop detected: ${name} is cycling through the same ${period} calls repeatedly. Change approach — summarize what you learned from the last results and try a different tool or arguments.`,
          true,
        );
      }
    }
    // Same-file edit thrash: many mutations to one file in a turn usually
    // means the model is flailing instead of reading the error. Let a few
    // legitimate iterative fixes through, then force a change of approach.
    if (name === "write_file" || name === "edit_file" || name === "multi_edit_file") {
      const target = typeof args.path === "string" ? args.path : "";
      if (target) {
        const n = (tracker.fileEdits.get(target) ?? 0) + 1;
        tracker.fileEdits.set(target, n);
        if (n >= 5) {
          return done(
            `Thrash detected: targeted ${target} ${n} times this turn. Stop rewriting blindly — re-read ${target} and the latest error, make one considered change, then verify with diagnostics or the test command.`,
            true,
          );
        }
      }
    }
  }

  opts.onToolCall?.(name, args, callId);

  let validated: unknown;
  try {
    validated = tool.schema.parse(args);
  } catch (err) {
    return done(formatInvalidArgs(name, err), true);
  }

  if (prog?.active) {
    const bashCmd = (validated as { command?: unknown })?.command;
    const bashRead =
      name === "bash" && typeof bashCmd === "string" && isReadOnlyBashCommand(bashCmd);
    if ((READ_ONLY_TOOLS.has(name) || bashRead) && prog.readsSinceMutation >= PROGRESS_GUARD_BLOCK_READS) {
      return done(
        `Progress guard: ${prog.readsSinceMutation} read-only calls since the last edit/write with no mutation. Stop reading and implement (edit_file/write_file/bash), or give a final answer if no change is needed.`,
        true,
      );
    }
    if (name === "read_file") {
      const key = readKey(validated, opts.cwd);
      if ((prog.seenReads.get(key) ?? 0) >= 2) {
        return done(
          `[duplicate read: read_file with these arguments already succeeded twice this turn. Use the content already returned above, or read a different offset/limit — do not re-read the same range.]`,
          false,
        );
      }
    }
  }

  if ((name === "edit_file" || name === "multi_edit_file") && opts.readFiles) {
    const p = (validated as { path?: unknown }).path;
    if (typeof p === "string") {
      let target = "";
      try {
        target = resolveWithin(opts.cwd, p);
      } catch {
        target = "";
      }
      if (target && !opts.readFiles.has(target)) {
        return done(
          `${name} requires reading ${p} first in this session; call read_file on it, then retry.`,
          true,
        );
      }
    }
  }

  const scratchDir = opts.scratchDir ?? opts.session?.scratchDir;
  const checkpoints =
    opts.checkpoints ??
    (opts.session ? new CheckpointStore(opts.session.id, opts.session.sessionsDir) : undefined);
  const toolCtx: ToolContext = {
    cwd: opts.cwd,
    signal: opts.signal,
    askQuestion: opts.askQuestion,
    scratchDir,
    backgroundTasks: opts.backgroundTasks,
    readFiles: opts.readFiles,
    todos: opts.todos ?? createTodoStore(),
    checkpoints,
    subagents:
      opts.subagentManager && (opts.agentDepth ?? 0) === 0
        ? {
            manager: opts.subagentManager,
            parent: {
              cwd: opts.cwd,
              provider: opts.provider,
              providerId: opts.providerId ?? "",
              model: opts.model,
              getContextWindowTokens: () => opts.contextWindowTokens,
              getLastPromptTokens: () => opts.lastPromptTokens,
              costLedger: opts.costLedger,
              getProvider: opts.getProvider ?? (() => opts.provider),
              permission: opts.permission,
              permissionMode: opts.permissionMode ?? DEFAULT_PERMISSION_MODE,
              askQuestion: opts.askQuestion,
              memorySnapshot: opts.memorySnapshot,
              scratchDir,
              backgroundTasks: opts.backgroundTasks,
              checkpoints,
              captureForCheckpoint: captureForCheckpoint
                ? (toolName, validated, cwd) => captureForCheckpoint(toolName, validated, { cwd })
                : undefined,
              signal: opts.signal,
              onSubagentEvent: opts.onSubagentEvent,
              onSubagentToolCall: opts.reportSubagentTools ? opts.onToolCall : undefined,
              onSubagentToolResult: opts.reportSubagentTools ? opts.onToolResult : undefined,
            },
          }
        : undefined,
  };

  let preview: string | undefined;
  try {
    preview = tool.preview?.(validated as never, toolCtx);
  } catch {
    preview = undefined; // preview is best-effort; execute() surfaces the real error
  }

  const decision = !tool.requiresPermission || await requestPermission(opts, { toolName: name, callId, args, preview });
  if (opts.signal?.aborted) return done("[interrupted]", true);
  if (decision !== true) {
    const reason = decision ? ` User reason: ${decision.deniedReason.slice(0, DENIED_ARGS_PREVIEW_CHARS)}` : "";
    return done(`Permission denied for ${name} with args ${JSON.stringify(args).slice(0, DENIED_ARGS_PREVIEW_CHARS)}.${reason}`, true);
  }

  // Shadow-copy mutation targets into the turn checkpoint before executing.
  captureForCheckpoint?.(name, validated, toolCtx);

  try {
    const output = await tool.execute(validated, toolCtx);
    if (verify) {
      const cmd = (validated as { command?: unknown })?.command;
      const bashReadOnly = name === "bash" && typeof cmd === "string" && isReadOnlyBashCommand(cmd);
      if (verificationPassed(name, typeof cmd === "string" ? cmd : undefined, output)) {
        verify.mutationsSinceVerify = 0;
      } else if (MUTATING_TOOLS.has(name) && !bashReadOnly) {
        verify.mutationsSinceVerify++;
      }
      if (MUTATING_TOOLS.has(name) && !bashReadOnly && typeof (validated as { path?: unknown })?.path === "string") {
        verify.changedFiles.add((validated as { path: string }).path);
      }
    }
    if (prog?.active) {
      const cmd = (validated as { command?: unknown })?.command;
      const bashRead = name === "bash" && typeof cmd === "string" && isReadOnlyBashCommand(cmd);
      if (MUTATING_TOOLS.has(name) && !bashRead) {
        prog.readsSinceMutation = 0;
        prog.seenReads.clear();
      } else if (READ_ONLY_TOOLS.has(name) || bashRead) {
        prog.readsSinceMutation++;
        if (name === "read_file") {
          const key = readKey(validated, opts.cwd);
          prog.seenReads.set(key, (prog.seenReads.get(key) ?? 0) + 1);
        }
        if (prog.readsSinceMutation === PROGRESS_GUARD_WARN_READS) {
          return done(
            `${output}\n[progress guard: ${prog.readsSinceMutation} read-only calls with no edit/write yet this turn. Stop exploring and implement, or give a final answer if no change is needed.]`,
            false,
          );
        }
      }
    }
    return done(output, false);
  } catch (err) {
    return done(`Error in ${name}: ${(err as Error).message}`, true);
  }
}
