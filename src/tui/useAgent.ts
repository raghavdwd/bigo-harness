import { useCallback, useRef } from "react";
import { runAgent } from "../agent/loop.js";
import type { PermissionFn, Provider } from "../agent/types.js";
import {
  addBashAllowRule,
  decidePermission,
  loadBashAllowlist,
  permissionCategory,
  type PermissionMode,
} from "../permissions.js";
import { SubagentManager } from "../subagents/manager.js";
import type { SessionStore } from "../session.js";
import { summarizeArgs, type TuiAction } from "./state.js";

export interface AgentRunnerOptions {
  getProvider: () => Provider;
  getProviderById: (providerId: string) => Provider;
  getProviderId: () => string;
  cwd: string;
  getSystemPrompt: () => string;
  session: SessionStore;
  getPermissionMode: () => PermissionMode;
  maxSteps: number;
  maxCostUsd?: number;
  getModel: () => string;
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
  const managerRef = useRef<SubagentManager | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const getManager = useCallback(() => {
    managerRef.current ??= new SubagentManager({ cwd: optsRef.current.cwd });
    return managerRef.current;
  }, []);

  const abort = useCallback(() => {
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

  const run = useCallback(async (task: string, runOpts?: { displayText?: string; recordSession?: boolean }) => {
    // Ref guard (not state): duplicate Enter events in one batch see stale state.
    if (abortRef.current) return;
    const o = optsRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    o.dispatch({ type: "submit", text: runOpts?.displayText ?? task });

    const permission: PermissionFn = ({ toolName, args, preview, subagent }) => {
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
        resolverRef.current = { resolve, toolName, args };
      });
    };

    try {
      const model = o.getModel();
      const provider = o.getProvider();
      const manager = getManager();
      // Background results that landed after the previous turn ended are
      // delivered into this run's context (and persisted to the session).
      const history = o.session.loadMessages();
      for (const note of manager.drainNotifications()) {
        const m = { role: "user" as const, content: note };
        o.session.appendMessage(m);
        history.push(m);
      }
      const pricing = await provider.getPricing?.(model).catch(() => undefined);
      const result = await runAgent({
        provider,
        model,
        cwd: o.cwd,
        task,
        systemPrompt: o.getSystemPrompt(),
        history,
        maxSteps: o.maxSteps,
        maxCostUsd: o.maxCostUsd,
        pricing,
        permission,
        signal: controller.signal,
        session: runOpts?.recordSession === false ? undefined : o.session,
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
            o.dispatch({
              type: "subagent_done",
              taskId: e.task.id,
              status: e.task.status as "done" | "error" | "cancelled",
              result: e.task.result ?? e.task.error,
            });
          }
        },
        onText: (d) => o.dispatch({ type: "stream_delta", text: d }),
        onToolCall: (name, args) => {
          if (name === "delegate") return; // the subagent card replaces the tool card
          o.dispatch({ type: "tool_start", name, argsSummary: summarizeArgs(name, args) });
        },
        onToolResult: (name, resultText, isError) => {
          if (name === "delegate") return;
          o.dispatch({ type: "tool_result", name, result: resultText, isError });
        },
      });
      o.dispatch({ type: "turn_done", usage: result.usage, interrupted: result.interrupted });
    } catch (err) {
      o.dispatch({ type: "turn_error", message: (err as Error).message });
    } finally {
      abortRef.current = null;
      resolverRef.current = null;
    }
  }, []);

  return {
    run,
    abort,
    resolvePermission,
    cancelSubagent: (id: string) => managerRef.current?.cancel(id) ?? false,
    cancelAllSubagents: () => managerRef.current?.cancelAll(),
    listSubagents: () => managerRef.current?.listTasks() ?? [],
  };
}
