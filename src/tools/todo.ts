import { z } from "zod";
import {
  activeTodoItems,
  addTodo,
  createTodoStore,
  formatTodos,
  updateTodo,
} from "../todo.js";
import type { ToolContext, ToolSpec } from "./registry.js";

const todoSchema = z
  .object({
    action: z.enum(["add", "update", "list"]),
    text: z.string().optional(),
    id: z.number().int().positive().optional(),
    status: z.enum(["pending", "in_progress", "completed", "cancelled"]).optional(),
  })
  .refine((a) => a.action !== "add" || (a.text !== undefined && a.text.trim().length > 0), {
    message: "add requires text",
  })
  .refine((a) => a.action !== "update" || a.id !== undefined, {
    message: "update requires id",
  })
  .refine((a) => a.action !== "update" || a.status !== undefined || a.text !== undefined, {
    message: "update requires status and/or text",
  });

export const todo: ToolSpec = {
  name: "todo",
  description:
    'Session task checklist. Always use it at the start of feature work, bug fixes, and multi-step tasks (3+ steps): create the checklist first, add items as they are discovered, keep exactly one in_progress, mark completed immediately when done, and cancel items that are abandoned. Do not use it for trivial one-step tasks. Actions: add {text}, update {id, status?, text?}, list {}. Statuses: pending, in_progress, completed, cancelled. Every call returns the full checklist.',
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["add", "update", "list"] },
      text: { type: "string", description: "item text (required for add)" },
      id: { type: "number", description: "item id (required for update)" },
      status: {
        type: "string",
        enum: ["pending", "in_progress", "completed", "cancelled"],
        description: "new status (update)",
      },
    },
    required: ["action"],
  },
  schema: todoSchema,
  requiresPermission: false,
  async execute(raw, ctx: ToolContext) {
    const args = todoSchema.parse(raw);
    const store = ctx.todos ?? (ctx.todos = createTodoStore());
    if (args.action === "list") return formatTodos(store);
    if (args.action === "add") {
      addTodo(store, args.text ?? "");
      return formatTodos(store);
    }
    updateTodo(store, args.id ?? 0, { text: args.text, status: args.status as never });
    const out = formatTodos(store);
    if (args.status === "in_progress" && activeTodoItems(store).filter((i) => i.status === "in_progress").length > 1) {
      return `${out}\nNote: more than one item is in_progress — finish or pause the others first.`;
    }
    return out;
  },
};
