import { useCallback, useEffect, useRef, useState } from "react";
import { runAgent } from "../agent/loop.js";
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
import { scratchpadSection, todoSection } from "../prompt.js";
import { createTodoStore, deriveTodos, type TodoStore } from "../todo.js";
import { buildToolSummary, reflectAndSave } from "../learning/reflection.js";
import { SubagentManager, type SubagentTaskSnapshot } from "../subagents/manager.js";
import type { BackgroundTaskManager } from "../tools/background.js";
import { cleanSuggestion, SUGGESTION_SYSTEM_PROMPT } from "./suggestion.js";
import type { SessionStore } from "../session.js";
import { summarizeArgs, type TuiAction } from "./state.js";

export interface AgentRunnerOptions {
  getProvider: () => Provider;
  getProviderById: (providerId: string) => Provider;
  getProviderId: () => string;
  cwd: string;
  getSystemPrompt: () => string;
  memorySnapshot?: string;
  backgroundTasks?: BackgroundTaskManager;
  session: SessionStore;
  getPermissionMode: () => PermissionMode;
  /** Current step cap (Infinity = unlimited); read live per run so /max applies to the next task. */
  getMaxSteps: () => number;
  maxCostUsd?: number;
  suggestionsEnabled?: boolean;
  learningEnabled?: boolean;
  getModel: () => string;
  onStepLimitStop: () => void;
  dispatch: (action: TuiAction) => void;
}

/** Bridges the agent loop's callbacks into TUI reducer actions, incl. keypress permissions. */
export function useAgentRun(opts: AgentRunnerOptions) {
  const abortRef = useRef<AbortController | null>(null);
  const resolverRef = useRef<{
    resolve: (allow: boolean) => void;
    toolName: string;
    args: Record<string, unknown>;
  } | null>(null);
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
    bumpTodos(deriveTodos(session.loadContextMessages()));
  }, [bumpTodos]);
  const resetTodos = useCallback(() => {
    bumpTodos(createTodoStore());
  }, [bumpTodos]);
  const questionResolverRef = useRef<{ resolve: (a: string | null) => void } | null>(null);
  const suggestionGenRef = useRef(0);
  const steeringQueueRef = useRef<string[]>([]);

  const drainSteering = useCallback(
    () => steeringQueueRef.current.splice(0).map((text) => ({ role: "user" as const, content: text })),
    [],
  );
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
    steeringQueueRef.current.length = 0;
    abortRef.current?.abort();
    managerRef.current?.cancelAll();
  }, []);

  const resolvePermission = useCallback(
    (allow: boolean, always?: "session" | "persistent") => {
      const pending = resolverRef.current;
      if (!pending) return;
      resolverRef.current = null;
      if (allow && always) {
        sessionAllowRef.current.add(permissionCategory(pending.toolName, pending.args));
        if (always === "persistent" && pending.toolName === "bash" && typeof pending.args.command === "string") {
          addBashAllowRule(pending.args.command);
        }
      }
      optsRef.current.dispatch({ type: "permission_resolved" });
      pending.resolve(allow);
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

  const run = useCallback(async (task: string, runOpts?: { displayText?: string; recordSession?: boolean; images?: readonly DraftImage[]; fromNotifications?: boolean }) => {
    // Ref guard (not state): duplicate Enter events in one batch see stale state.
    if (abortRef.current) return;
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

    const permission: PermissionFn = ({ toolName, args, preview, subagent, signal = controller.signal }) => {
      if (signal.aborted) return Promise.resolve(false);
      const argsSummary = summarizeArgs(toolName, args);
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
      o.dispatch({
        type: "permission_pending",
        toolName,
        argsSummary,
        preview,
        subagentLabel: subagent ? `${subagent.type} subagent ${subagent.id}` : undefined,
      });
      return new Promise<boolean>((resolve) => {
        const finish = (allowed: boolean) => {
          signal.removeEventListener("abort", onAbort);
          resolve(allowed);
        };
        const onAbort = () => {
          if (resolverRef.current?.resolve === finish) resolvePermission(false);
          else finish(false);
        };
        resolverRef.current = { resolve: finish, toolName, args };
        signal.addEventListener("abort", onAbort, { once: true });
      });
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

    try {
      const model = o.getModel();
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
      // Steering typed just as the previous turn ended joins this run's context.
      for (const m of drainSteering()) {
        o.session.appendMessage(m);
        history.push(m);
      }
      const pricing = await provider.getPricing?.(model).catch(() => undefined);
      const result = await runAgent({
        provider,
        model,
        cwd: o.cwd,
        task,
        images: runOpts?.images,
        systemPrompt: o.getSystemPrompt(),
        getVolatileSection: () =>
          `${scratchpadSection(o.session.scratchDir)}${todoSection(todosRef.current.items)}`,
        onStepUsage: (usage) => o.dispatch({ type: "step_usage", usage }),
        memorySnapshot: o.memorySnapshot,
        history,
        maxSteps: o.getMaxSteps(),
        maxCostUsd: o.maxCostUsd,
        pricing,
        permission,
        askQuestion,
        confirmContinuation: askQuestion,
        getSteeringMessages: drainSteering,
        backgroundTasks: o.backgroundTasks,
        readFiles: readFilesRef.current,
        todos: todosRef.current,
        signal: controller.signal,
        session: o.session,
        recordSession: runOpts?.recordSession,
        onImageWarning: (text) => o.dispatch({ type: "system", text }),
        subagentManager: manager,
        getProvider: o.getProviderById,
        providerId: o.getProviderId(),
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
          o.dispatch({ type: "tool_start", name, callId, argsSummary: summarizeArgs(name, args ?? {}) });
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
      o.dispatch({
        type: "turn_done",
        usage: result.usage,
        interrupted: result.interrupted,
        completed: result.completed ? { finalText: result.text, elapsedMs } : undefined,
      });
      // Self-learning: record the episode and (detached, serialized) reflect
      // durable lessons into project memory for future sessions.
      if (o.learningEnabled && runOpts?.recordSession !== false && task.trim()) {
        const turnMessages = result.messages.slice(history.length + 2);
        appendEpisode(
          {
            sessionId: o.session.id,
            taskPreview: task,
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
        if (!result.interrupted && !result.stoppedAtStepLimit && result.text.trim()) {
          const summary = buildToolSummary(turnMessages);
          reflectionChainRef.current = reflectionChainRef.current
            .then(() =>
              reflectAndSave({
                provider,
                model,
                cwd: o.cwd,
                task,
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
      abortRef.current = null;
      resolverRef.current = null;
      questionResolverRef.current = null;
      // A background task may have finished while this turn was wrapping up:
      // if we're idle now, wake a turn so the agent sees the notification.
      queueMicrotask(() => wakeRef.current());
    }
  }, []);

  wakeRef.current = () => {
    const manager = optsRef.current.backgroundTasks;
    if (abortRef.current || !manager?.hasNotifications()) return;
    void run("", { fromNotifications: true });
  };

  useEffect(() => {
    const manager = opts.backgroundTasks;
    if (!manager) return;
    return manager.subscribe(() => wakeRef.current());
  }, [opts.backgroundTasks]);

  return {
    run,
    abort,
    backgroundCurrentBash: () => optsRef.current.backgroundTasks?.backgroundForeground() ?? null,
    queueSteering: (text: string) => {
      steeringQueueRef.current.push(text);
    },
    resolvePermission,
    resolveQuestion,
    cancelSubagent: (id: string) => managerRef.current?.cancel(id) ?? false,
    cancelAllSubagents: () => managerRef.current?.cancelAll(),
    listSubagents: () => managerRef.current?.listTasks() ?? [],
    listSubagentStatuses: (): SubagentTaskSnapshot[] => managerRef.current?.listTaskStatuses() ?? [],
    syncTodos,
    resetTodos,
    todos: todosRef.current,
    getTodos: () => todosRef.current,
  };
}
