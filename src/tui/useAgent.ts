import { useCallback, useRef } from "react";
import { runAgent } from "../agent/loop.js";
import type { PermissionFn, Provider } from "../agent/types.js";
import { ARG_SUMMARY_CHARS } from "../config/constants.js";
import type { SessionStore } from "../session.js";
import type { TuiAction } from "./state.js";

export interface AgentRunnerOptions {
  getProvider: () => Provider;
  cwd: string;
  getSystemPrompt: () => string;
  session: SessionStore;
  autoAllow: boolean;
  maxSteps: number;
  maxCostUsd?: number;
  getModel: () => string;
  dispatch: (action: TuiAction) => void;
}

/** Bridges the agent loop's callbacks into TUI reducer actions, incl. keypress permissions. */
export function useAgentRun(opts: AgentRunnerOptions) {
  const abortRef = useRef<AbortController | null>(null);
  const resolverRef = useRef<((allow: boolean) => void) | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const abort = useCallback(() => abortRef.current?.abort(), []);

  const resolvePermission = useCallback(
    (allow: boolean) => {
      const resolve = resolverRef.current;
      if (!resolve) return;
      resolverRef.current = null;
      optsRef.current.dispatch({ type: "permission_resolved" });
      resolve(allow);
    },
    [],
  );

  const run = useCallback(async (task: string, runOpts?: { displayText?: string; recordSession?: boolean }) => {
    const o = optsRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    o.dispatch({ type: "submit", text: runOpts?.displayText ?? task });

    const permission: PermissionFn = ({ toolName, args, preview }) => {
      const argsSummary = JSON.stringify(args).slice(0, ARG_SUMMARY_CHARS);
      if (preview) o.dispatch({ type: "tool_preview", preview });
      if (o.autoAllow) return Promise.resolve(true);
      o.dispatch({ type: "permission_pending", toolName, argsSummary, preview });
      return new Promise<boolean>((resolve) => {
        resolverRef.current = resolve;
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
          o.dispatch({ type: "tool_start", name, argsSummary: JSON.stringify(args).slice(0, ARG_SUMMARY_CHARS) }),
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
