import type { PermissionRequest } from "../agent/types.js";
import { summarizeArgs, type TuiAction } from "./state.js";

type Entry = {
  request: PermissionRequest;
  resolve: (allow: boolean) => void;
  onAbort?: () => void;
  settled: boolean;
};

export interface PermissionQueue {
  enqueue(request: PermissionRequest): Promise<boolean>;
  /** The prompt currently on screen, if any. */
  active(): PermissionRequest | undefined;
  answer(allow: boolean): void;
  close(): void;
}

/**
 * Serializes permission requests from concurrent subagents: one prompt on
 * screen at a time, each settled exactly once, FIFO.
 */
export function createPermissionQueue(
  turnSignal: AbortSignal,
  dispatch: (action: TuiAction) => void,
): PermissionQueue {
  const entries: Entry[] = [];
  let closed = turnSignal.aborted;

  const drop = (entry: Entry): boolean => {
    const index = entries.indexOf(entry);
    if (index < 0) return false;
    entries.splice(index, 1);
    return index === 0;
  };

  const settle = (entry: Entry, allow: boolean) => {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.onAbort) entry.request.signal?.removeEventListener("abort", entry.onAbort);
    entry.resolve(allow);
  };

  const show = () => {
    const entry = entries[0];
    if (!entry) {
      dispatch({ type: "permission_resolved" });
      return;
    }
    const { toolName, args, preview, subagent } = entry.request;
    dispatch({
      type: "permission_pending",
      toolName,
      argsSummary: summarizeArgs(toolName, args),
      preview,
      subagentLabel: subagent ? `${subagent.type} subagent ${subagent.id}` : undefined,
    });
  };

  const close = () => {
    turnSignal.removeEventListener("abort", close);
    if (closed && !entries.length) return;
    closed = true;
    const hadVisible = entries.length > 0;
    for (const entry of [...entries]) settle(entry, false);
    entries.length = 0;
    if (hadVisible) dispatch({ type: "permission_resolved" });
  };

  turnSignal.addEventListener("abort", close, { once: true });

  return {
    enqueue(request) {
      if (closed || turnSignal.aborted || request.signal?.aborted) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const entry: Entry = { request, resolve, settled: false };
        entry.onAbort = () => {
          if (entry.settled) return;
          const wasVisible = drop(entry);
          settle(entry, false);
          if (wasVisible) show();
        };
        request.signal?.addEventListener("abort", entry.onAbort, { once: true });
        entries.push(entry);
        if (entries.length === 1) show();
      });
    },
    active: () => entries[0]?.request,
    answer(allow) {
      const entry = entries[0];
      if (!entry) return;
      entries.shift();
      settle(entry, allow);
      show();
    },
    close,
  };
}
