import { z } from "zod";
import { formatTaskStatus } from "../subagents/manager.js";
import type { ToolSpec } from "./registry.js";

const schema = z.object({ task_id: z.string().min(1).optional() });

export const subagentStatus: ToolSpec = {
  name: "subagent_status",
  description:
    "Check on subagents you started with delegate: status, tool calls so far, recent activity, and latest output. Use it to answer progress questions (or decide whether to wait/cancel) without cancelling the task. Omit task_id to list all subagents.",
  parameters: {
    type: "object",
    properties: {
      task_id: { type: "string", description: "subagent task id, e.g. 'explore-1'; omit to list all" },
    },
  },
  schema,
  requiresPermission: false,
  parallelSafe: true,
  async execute(raw, ctx) {
    const args = schema.parse(raw);
    const manager = ctx.subagents?.manager;
    if (!manager) throw new Error("subagent_status is only available to the main agent.");
    if (args.task_id) {
      const snap = manager.getTaskStatus(args.task_id);
      if (!snap) {
        const known = manager.listTaskStatuses().map((s) => s.id).join(", ") || "none";
        throw new Error(`Unknown subagent task "${args.task_id}". Known tasks: ${known}`);
      }
      return formatTaskStatus(snap);
    }
    const all = manager.listTaskStatuses();
    if (!all.length) return "No subagents started yet in this session.";
    return all.map((s) => formatTaskStatus(s)).join("\n\n");
  },
};
