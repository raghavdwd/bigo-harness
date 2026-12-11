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
import type { SessionStore } from "../session.js";
import { summarizeArgs, type TuiAction } from "./state.js";

export interface AgentRunnerOptions {
  getProvider: () => Provider;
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
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const abort = useCallback(() => abortRef.current?.abort(), []);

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

    const permission: PermissionFn = ({ toolName, args, preview }) => {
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
      o.dispatch({ type: "permission_pending", toolName, argsSummary, preview });
      return new Promise<boolean>((resolve) => {
        resolverRef.current = { resolve, toolName, args };
      });
    };

    try {
      const model = o.getModel();
      const provider = o.getProvider();
      const pricing = await provider.getPricing?.(model).catch(() => undefined);
      const result = await runAgent({
        provider,
        model,
        cwd: o.cwd,
        task,
        systemPrompt: o.getSystemPrompt(),
        history: o.session.loadMessages(),
        maxSteps: o.maxSteps,
        maxCostUsd: o.maxCostUsd,
        pricing,
        permission,
        signal: controller.signal,
        session: runOpts?.recordSession === false ? undefined : o.session,
        onText: (d) => o.dispatch({ type: "stream_delta", text: d }),
        onToolCall: (name, args) =>
          o.dispatch({ type: "tool_start", name, argsSummary: summarizeArgs(name, args) }),
        onToolResult: (name, resultText, isError) =>
          o.dispatch({ type: "tool_result", name, result: resultText, isError }),
      });
      o.dispatch({ type: "turn_done", usage: result.usage, interrupted: result.interrupted });
    } catch (err) {
      o.dispatch({ type: "turn_error", message: (err as Error).message });
    } finally {
      abortRef.current = null;
      resolverRef.current = null;
    }
  }, []);

  return { run, abort, resolvePermission };
}
