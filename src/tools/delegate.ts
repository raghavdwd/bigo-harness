import { z } from "zod";
import type { ToolSpec } from "./registry.js";

const delegateSchema = z.object({
  subagent_type: z.string().min(1),
  description: z.string().min(1),
  prompt: z.string().min(1),
  background: z.boolean().optional(),
});

export const delegate: ToolSpec = {
  name: "delegate",
  description:
    "Delegate a bounded, independent subtask to a specialized subagent running in its own isolated context. Use for parallel exploration/research or side tasks that would flood the main context with logs/search results; the subagent returns only a distilled summary. Give it a complete, self-contained prompt (objective, output format, boundaries) — it does not see this conversation. Set background:true (default for explore) to keep working while it runs; its result arrives later as a <task_notification>. Set background:false when you need the result before proceeding. You may call delegate multiple times in one turn for independent facets. Background subagents are restricted to read-only tools.",
  parameters: {
    type: "object",
    properties: {
      subagent_type: {
        type: "string",
        description: "subagent id, e.g. 'explore' (read-only) or 'general' (full tools)",
      },
      description: { type: "string", description: "short 3-5 word description of the task" },
      prompt: { type: "string", description: "complete self-contained task prompt for the subagent" },
      background: {
        type: "boolean",
        description: "true: run in background and return immediately (result arrives as task_notification); false: wait for the result",
      },
    },
    required: ["subagent_type", "description", "prompt"],
  },
  schema: delegateSchema,
  requiresPermission: false,
  parallelSafe: true,
  async execute(raw, ctx) {
    const args = delegateSchema.parse(raw);
    const subagents = ctx.subagents;
    if (!subagents) throw new Error("Subagents are not available in this session.");
    const { manager, parent } = subagents;

    const defs = manager.getDefs();
    const def = defs.find((d) => d.id === args.subagent_type);
    if (!def) {
      throw new Error(
        `Unknown subagent_type "${args.subagent_type}". Available: ${defs.map((d) => d.id).join(", ")}`,
      );
    }

    const background = args.background ?? def.backgroundDefault;
    if (background) {
      const handle = manager.spawnBackground(def, args.prompt, args.description, parent);
      const withheld = handle.withheldTools.length
        ? ` Mutating tools are withheld in background mode (${handle.withheldTools.join(", ")}); it is running read-only.`
        : "";
      return `Background subagent ${handle.id} (${def.id}) started.${withheld} Continue with other work; its result will arrive as a <task_notification>.`;
    }

    const info = await manager.runForeground(def, args.prompt, args.description, parent);
    const header =
      info.status === "done"
        ? `Subagent ${info.id} (${def.id}) completed:`
        : `Subagent ${info.id} (${def.id}) ended with status ${info.status}:`;
    return `${header}\n\n${info.result ?? info.error ?? ""}`;
  },
};
