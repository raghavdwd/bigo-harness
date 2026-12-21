import { useCallback, useEffect, useRef, useState } from "react";
import { runAgent } from "../agent/loop.js";
import { compactSession } from "../agent/compact.js";
import { priceUsage, type AskQuestionFn, type PermissionFn, type Provider, type Usage } from "../agent/types.js";
import type { DraftImage } from "../images.js";
import {
  addBashAllowRule,
  decidePermission,
  loadBashAllowlist,
  permissionCategory,
  type PermissionMode,
} from "../permissions.js";
import { appendEpisode } from "../learning/episodes.js";
import { memoryIndexForPrompt } from "../learning/memory.js";
import { scratchpadSection, todoSection } from "../prompt.js";
import { createTodoStore, deriveTodos, type TodoStore } from "../todo.js";
import { buildToolSummary, reflectAndSave } from "../learning/reflection.js";
import { SubagentManager, type SubagentTaskSnapshot } from "../subagents/manager.js";
import type { BackgroundTaskManager } from "../tools/background.js";
import { cleanSuggestion, SUGGESTION_SYSTEM_PROMPT } from "./suggestion.js";
import type { SessionStore } from "../session.js";
import { summarizeArgs, type TuiAction } from "./state.js";
import { createPermissionQueue, type PermissionQueue } from "./permissionQueue.js";

export interface AgentRunnerOptions {
  getProvider: () => Provider;
  getProviderById: (providerId: string) => Provider;
  getProviderId: () => string;
  cwd: string;
  getSystemPrompt: (memorySnapshot: string) => string;
  backgroundTasks?: BackgroundTaskManager;
  session: SessionStore;
  getPermissionMode: () => PermissionMode;
  /** Current step cap (Infinity = unlimited); read live per run so /max applies to the next task. */
  getMaxSteps: () => number;
  maxCostUsd?: number;
  suggestionsEnabled?: boolean;
  learningEnabled?: boolean;
  getModel: () => string;
  /** Live model context window (tokens) for the 80%-fill compaction gate; undefined = legacy budget. */
  getContextWindowTokens?: () => number | undefined;
  getLastPromptTokens?: () => number | undefined;
  onStepLimitStop: () => void;
  dispatch: (action: TuiAction) => void;
}

/** Bridges the agent loop's callbacks into TUI reducer actions, incl. keypress permissions. */
export function useAgentRun(opts: AgentRunnerOptions) {
  const abortRef = useRef<AbortController | null>(null);
  const manualCompactionRef = useRef<AbortController | null>(null);
  const queueRef = useRef<PermissionQueue | null>(null);
  const sessionAllowRef = useRef(new Set<string>());
  const readFilesRef = useRef(new Set<string>());
  const todosRef = useRef<TodoStore>(createTodoStore());
  const todosSessionRef = useRef<string | null>(null);
  const [todoVersion, setTodoVersion] = useState(0);
  const bumpTodos = useCallback((store: TodoStore) => {
    todosRef.current = store;
    setTodoVersion((v) => v + 1);
  }, []);
  const syncTodos = useCallback((session: SessionStore) => {
    todosSessionRef.current = session.id;
    // Full transcript, not context: compaction drops old tool calls from
    // context, but todos must survive it (and a restart) until clear/rewind.
    bumpTodos(deriveTodos(session.loadMessages()));
  }, [bumpTodos]);
  const resetTodos = useCallback(() => {
    todosSessionRef.current = null;
    bumpTodos(createTodoStore());
  }, [bumpTodos]);
  // Seed the panel from the resumed session on mount / session switch,
  // before any prompt is sent.
  useEffect(() => {
    if (todosSessionRef.current !== opts.session.id) syncTodos(opts.session);
  }, [opts.session.id, opts.session, syncTodos]);
  const questionResolverRef = useRef<{ resolve: (a: string | null) => void } | null>(null);
  const suggestionGenRef = useRef(0);
  const steeringQueueRef = useRef<readonly string[]>([]);
  const [queuedMessages, setQueuedMessages] = useState(steeringQueueRef.current);

  const publishSteering = useCallback((next: readonly string[]) => {
    steeringQueueRef.current = next;
    setQueuedMessages(next);
  }, []);

  const clearSteering = useCallback(() => {
    if (!steeringQueueRef.current.length) return;
    publishSteering([]);
  }, [publishSteering]);
  const reflectionChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const managerRef = useRef<SubagentManager | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const getManager = useCallback(() => {
    managerRef.current ??= new SubagentManager({ cwd: optsRef.current.cwd });
    return managerRef.current;
  }, []);

  const abort = useCallback(() => {
    suggestionGenRef.current++;
    clearSteering();
    abortRef.current?.abort();
    manualCompactionRef.current?.abort();
    managerRef.current?.cancelAll();
  }, [clearSteering]);

  const resolvePermission = useCallback(
    (allow: boolean, always?: "session" | "persistent", requestId?: number, reason?: string) => {
      const queue = queueRef.current;
      const pending = queue?.active();
      if (!queue || !pending || (requestId !== undefined && pending.id !== requestId)) return;
      if (allow && always) {
        sessionAllowRef.current.add(permissionCategory(pending.toolName, pending.args));
        if (always === "persistent" && pending.toolName === "bash" && typeof pending.args.command === "string") {
          addBashAllowRule(pending.args.command);
        }
      }
      queue.answer(!allow && reason?.trim() ? { deniedReason: reason.trim() } : allow);
    },
    [],
  );

  const resolveQuestion = useCallback((answer: string | null) => {
    const pending = questionResolverRef.current;
    if (!pending) return;
    questionResolverRef.current = null;
    optsRef.current.dispatch({ type: "question_resolved" });
    pending.resolve(answer);
  }, []);

  const wakeRef = useRef<() => void>(() => {});

  const compact = useCallback(async () => {
    if (abortRef.current || manualCompactionRef.current) return;
    const controller = new AbortController();
    manualCompactionRef.current = controller;
    const o = optsRef.current;
    let resetMetrics = false;
    o.dispatch({ type: "compaction", active: true });
    try {
      const result = await compactSession(o.session, {
        provider: o.getProvider(),
        model: o.getModel(),
        signal: controller.signal,
      });
      resetMetrics = Boolean(result);
      if (result?.usage) o.dispatch({ type: "usage_recorded", usage: result.usage });
      return controller.signal.aborted ? undefined : result;
    } finally {
      manualCompactionRef.current = null;
      o.dispatch({ type: "compaction", active: false, resetMetrics });
      queueMicrotask(() => wakeRef.current());
    }
  }, []);

  const run = useCallback(async (task: string, runOpts?: { displayText?: string; recordSession?: boolean; images?: readonly DraftImage[] }) => {
    // Ref guard (not state): duplicate Enter events in one batch see stale state.
    if (abortRef.current || manualCompactionRef.current) return;
    const suggestionGen = ++suggestionGenRef.current;
    const o = optsRef.current;
    const recordExtraUsage = (usage: Usage) => {
      o.session.appendUsage(usage);
      if (optsRef.current.session === o.session) o.dispatch({ type: "usage_recorded", usage });
    };
    const controller = new AbortController();
    abortRef.current = controller;
    const startedAt = Date.now();
    if (task.trim() || runOpts?.displayText || runOpts?.images?.length) {
      o.dispatch({ type: "submit", text: runOpts?.displayText ?? task, imageCount: runOpts?.images?.length });
    } else {
      o.dispatch({ type: "turn_start" });
    }

    const permissionQueue = createPermissionQueue(controller.signal, o.dispatch);
    queueRef.current = permissionQueue;
    const permission: PermissionFn = ({ toolName, args, preview, subagent, signal = controller.signal }) => {
      if (preview) o.dispatch({ type: "tool_preview", preview });
      const persistent =
        toolName === "bash" ? new Set(loadBashAllowlist()) : new Set<string>();
      const decision = decidePermission(
        o.getPermissionMode(),
        toolName,
        args,
        sessionAllowRef.current,
        persistent,
      );
      if (decision === "allow") return Promise.resolve(true);
      if (decision === "deny") return Promise.resolve(false);
      return permissionQueue.enqueue({ toolName, args, preview, subagent, signal });
    };

    const askQuestion: AskQuestionFn = (request) => {
      if (controller.signal.aborted) return Promise.resolve(null);
      o.dispatch({ type: "question_pending", ...request });
      return new Promise<string | null>((resolve) => {
        const onAbort = () => resolveQuestion(null);
        questionResolverRef.current = { resolve: (answer) => {
          controller.signal.removeEventListener("abort", onAbort);
          resolve(answer);
        } };
        controller.signal.addEventListener("abort", onAbort, { once: true });
      });
    };

    let completed = false;
    try {
      const model = o.getModel();
      const providerId = o.getProviderId();
      const provider = o.getProvider();
      const manager = getManager();
      // Background results that landed after the previous turn ended are
      // delivered into this run's context (and persisted to the session).
      const history = o.session.loadContextMessages();
      if (todosSessionRef.current !== o.session.id) syncTodos(o.session);
      void todoVersion;
      for (const note of manager.drainNotifications()) {
        const m = { role: "user" as const, content: note };
        o.session.appendMessage(m);
        history.push(m);
      }
      // Background bash tasks that finished between turns ride along too.
      for (const note of o.backgroundTasks?.drainNotifications() ?? []) {
        const m = { role: "user" as const, content: note };
        o.session.appendMessage(m);
        history.push(m);
      }
      const pricing = await provider.getPricing?.(model).catch(() => undefined);
      const memorySnapshot = memoryIndexForPrompt(o.cwd);
      const result = await runAgent({
        requireVerification: true,
        provider,
        model,
        contextWindowTokens: o.getContextWindowTokens?.(),
        lastPromptTokens: o.getLastPromptTokens?.(),
        cwd: o.cwd,
        task,
        images: runOpts?.images,
        systemPrompt: o.getSystemPrompt(memorySnapshot),
        getVolatileSection: () =>
          `${scratchpadSection(o.session.scratchDir)}${todoSection(todosRef.current.items)}`,
        onStepUsage: (usage) => o.dispatch({ type: "step_usage", usage }),
        onRequestMetrics: (metrics) => o.dispatch({ type: "request_metrics", providerId, selectedModel: model, metrics }),
        onCompaction: (active) => o.dispatch({ type: "compaction", active }),
        memorySnapshot,
        history,
        maxSteps: o.getMaxSteps(),
        maxCostUsd: o.maxCostUsd,
        pricing,
        permission,
        askQuestion,
        confirmContinuation: askQuestion,
        getSteeringMessages: () => {
          const queued = steeringQueueRef.current.slice();
          clearSteering();
          if (queued.length) o.dispatch({ type: "steering_delivered", messages: queued });
          return queued.map((text) => ({ role: "user" as const, content: text }));
        },
        backgroundTasks: o.backgroundTasks,
        readFiles: readFilesRef.current,
        todos: todosRef.current,
        signal: controller.signal,
        session: o.session,
        recordSession: runOpts?.recordSession,
        onImageWarning: (text) => o.dispatch({ type: "system", text }),
        subagentManager: manager,
        getProvider: o.getProviderById,
        providerId,
        onSubagentEvent: (e) => {
          if (e.type === "start") {
            o.dispatch({
              type: "subagent_start",
              taskId: e.task.id,
              subagentType: e.task.type,
              description: e.task.description,
            });
          } else if (e.type === "progress") {
            o.dispatch({ type: "subagent_progress", taskId: e.task.id, activity: e.activity });
          } else {
            if (e.task.usage) recordExtraUsage(e.task.usage);
            o.dispatch({
              type: "subagent_done",
              taskId: e.task.id,
              status: e.task.status as "done" | "error" | "cancelled",
              result: e.task.result ?? e.task.error,
            });
          }
        },
        onText: (d) => o.dispatch({ type: "stream_delta", text: d }),
        onToolCall: (name, args, callId) => {
          const command = name === "bash" && typeof args.command === "string" ? args.command : undefined;
          const filePath = typeof args.path === "string" ? args.path : undefined;
          o.dispatch({ type: "tool_start", name, callId, argsSummary: summarizeArgs(name, args), command, filePath });
        },
        onToolResult: (name, resultText, isError, callId) => {
          if (name === "todo" && !isError) bumpTodos(todosRef.current);
          o.dispatch({ type: "tool_result", name, callId, result: resultText, isError });
        },
      });
      if (runOpts?.recordSession === false) o.session.appendUsage(result.usage);
      if (result.stoppedAtStepLimit) {
        o.dispatch({ type: "system", text: `Stopped after ${result.steps} steps.` });
        o.onStepLimitStop();
      }
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      if (result.completed && runOpts?.recordSession !== false) {
        o.session.appendCompletedTurn({ fromMessage: history.length, elapsedMs });
      }
      completed = result.completed === true && !controller.signal.aborted;
      o.dispatch({
        type: "turn_done",
        usage: result.usage,
        interrupted: result.interrupted,
        completed: result.completed ? { finalText: result.text, elapsedMs } : undefined,
      });
      // Self-learning: record the episode and (detached, serialized) reflect
      // durable lessons into project memory for future sessions.
      if (o.learningEnabled && runOpts?.recordSession !== false && result.userInputs.length) {
        const { turnMessages, userInputs } = result;
        appendEpisode(
          {
            sessionId: o.session.id,
            taskPreview: task || userInputs[0],
            toolsUsed: [
              ...new Set(
                turnMessages.filter((m) => m.role === "tool").map((m) => m.name ?? "tool"),
              ),
            ],
            outcome: result.interrupted
              ? "cancelled"
              : result.text.includes("[stopped:")
                ? "stopped"
                : "completed",
            promptTokens: result.usage.promptTokens,
            completionTokens: result.usage.completionTokens,
            costUsd: result.costUsd,
            provider: o.getProviderId(),
            model,
            permissionMode: o.getPermissionMode(),
          },
          o.cwd,
        );
        if (result.completed && result.text.trim()) {
          const summary = buildToolSummary(turnMessages);
          reflectionChainRef.current = reflectionChainRef.current
            .then(() =>
              reflectAndSave({
                provider,
                model,
                cwd: o.cwd,
                userInputs,
                resultText: result.text,
                toolSummary: summary,
                signal: controller.signal,
                onUsage: (usage) => recordExtraUsage(priceUsage(usage, pricing)),
              }),
            )
            .catch(() => 0);
        }
      }
      // Ghost follow-up suggestion for the input box (detached, never blocks).
      if (
        o.suggestionsEnabled &&
        steeringQueueRef.current.length === 0 &&
        !result.interrupted &&
        !result.stoppedAtStepLimit &&
        result.text.trim() &&
        runOpts?.recordSession !== false
      ) {
        void (async () => {
          try {
            let text = "";
            const response = await provider.stream(
              model,
              [
                { role: "system", content: SUGGESTION_SYSTEM_PROMPT },
                {
                  role: "user",
                  content: `Last user message:\n${task.slice(0, 1000)}\n\nLast assistant response:\n${result.text.slice(0, 3000)}`,
                },
              ],
              [],
              (d) => {
                text += d;
              },
              controller.signal,
            );
            recordExtraUsage(priceUsage(response.usage, pricing));
            const cleaned = cleanSuggestion(text);
            if (cleaned && suggestionGenRef.current === suggestionGen) {
              o.dispatch({ type: "suggestion_set", text: cleaned });
            }
          } catch {
            // suggestions are best-effort
          }
        })();
      }
    } catch (err) {
      if (o.learningEnabled && runOpts?.recordSession !== false && task.trim()) {
        appendEpisode(
          {
            sessionId: o.session.id,
            taskPreview: task,
            toolsUsed: [],
            outcome: "error",
            error: (err as Error).message,
            promptTokens: 0,
            completionTokens: 0,
            provider: o.getProviderId(),
            model: o.getModel(),
            permissionMode: o.getPermissionMode(),
          },
          o.cwd,
        );
      }
      o.dispatch({ type: "turn_error", message: (err as Error).message, usage: o.session.loadUsage() });
    } finally {
      if (!completed && steeringQueueRef.current.length) {
        clearSteering();
        o.dispatch({ type: "system", text: "Queued messages cleared when the turn stopped." });
      }
      abortRef.current = null;
      queueRef.current?.close();
      queueRef.current = null;
      questionResolverRef.current = null;
      queueMicrotask(() => wakeRef.current());
    }
  }, [clearSteering]);

  wakeRef.current = () => {
    if (abortRef.current || manualCompactionRef.current) return;
    const [task, ...remaining] = steeringQueueRef.current;
    if (task !== undefined) {
      publishSteering(remaining);
      void run(task);
    } else if (optsRef.current.backgroundTasks?.hasNotifications()) {
      void run("");
    }
  };

  useEffect(() => {
    const manager = opts.backgroundTasks;
    if (!manager) return;
    return manager.subscribe(() => wakeRef.current());
  }, [opts.backgroundTasks]);

  return {
    run,
    compact,
    abort,
    isCompacting: () => manualCompactionRef.current !== null,
    waitForMemory: () => reflectionChainRef.current,
    isRunning: () => abortRef.current !== null,
    backgroundCurrentBash: () => optsRef.current.backgroundTasks?.backgroundForeground() ?? null,
    queuedMessages,
    queueSteering: (text: string) => {
      if (!abortRef.current || abortRef.current.signal.aborted) return false;
      publishSteering([...steeringQueueRef.current, text]);
      return true;
    },
    updateQueuedMessages: (expected: readonly string[], next: readonly string[]) => {
      if (steeringQueueRef.current !== expected) return false;
      publishSteering(next);
      return true;
    },
    resolvePermission,
    resolveQuestion,
    cancelSubagent: (id: string) => managerRef.current?.cancel(id) ?? false,
    cancelAllSubagents: () => managerRef.current?.cancelAll(),
    listSubagents: () => managerRef.current?.listTasks() ?? [],
    listSubagentStatuses: (): SubagentTaskSnapshot[] => managerRef.current?.listTaskStatuses() ?? [],
    syncTodos,
    resetReadFiles: () => readFilesRef.current.clear(),
    resetTodos,
    todos: todosRef.current,
    getTodos: () => todosRef.current,
  };
}
