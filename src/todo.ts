import {
  TODO_MAX_ITEMS,
  TODO_PROMPT_MAX_ITEMS,
  TODO_TEXT_MAX_CHARS,
} from "./config/constants.js";
import type { Message } from "./agent/types.js";

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface TodoItem {
  id: number;
  text: string;
  status: TodoStatus;
}

export interface TodoStore {
  items: TodoItem[];
  nextId: number;
}

export function createTodoStore(): TodoStore {
  return { items: [], nextId: 1 };
}

export const TODO_STATUSES: readonly TodoStatus[] = [
  "pending",
  "in_progress",
  "completed",
  "cancelled",
];

export function isTodoStatus(v: unknown): v is TodoStatus {
  return typeof v === "string" && (TODO_STATUSES as readonly string[]).includes(v);
}

export function addTodo(store: TodoStore, text: string): TodoItem {
  const trimmed = text.trim().slice(0, TODO_TEXT_MAX_CHARS);
  if (!trimmed) throw new Error("todo text must not be empty.");
  const active = store.items.filter((i) => i.status !== "cancelled").length;
  if (active >= TODO_MAX_ITEMS) {
    throw new Error(`Todo list is full (${TODO_MAX_ITEMS} active items). Complete or cancel an item first.`);
  }
  const item: TodoItem = { id: store.nextId++, text: trimmed, status: "pending" };
  store.items.push(item);
  return item;
}

export function updateTodo(
  store: TodoStore,
  id: number,
  changes: { text?: string; status?: TodoStatus },
): TodoItem {
  const item = store.items.find((i) => i.id === id);
  if (!item) throw new Error(`No todo item #${id}.`);
  if (item.status === "cancelled") {
    throw new Error(`Todo #${id} is cancelled and cannot be changed.`);
  }
  if (changes.text !== undefined) {
    const trimmed = changes.text.trim().slice(0, TODO_TEXT_MAX_CHARS);
    if (!trimmed) throw new Error("todo text must not be empty.");
    item.text = trimmed;
  }
  if (changes.status !== undefined) item.status = changes.status;
  return item;
}

export function activeTodoItems(store: TodoStore): TodoItem[] {
  return store.items.filter((i) => i.status === "pending" || i.status === "in_progress");
}

const GLYPH: Record<TodoStatus, string> = {
  pending: "○",
  in_progress: "▶",
  completed: "✓",
  cancelled: "✗",
};

export function formatTodoLine(item: TodoItem): string {
  return `#${item.id} ${GLYPH[item.status]} ${item.status} ${item.text}`;
}

export function formatTodos(store: TodoStore): string {
  if (!store.items.length) return "[todo] (empty) No items yet.";
  const done = store.items.filter((i) => i.status === "completed").length;
  const live = store.items.filter((i) => i.status !== "cancelled").length;
  const inProgress = store.items.filter((i) => i.status === "in_progress").length;
  const header = `[todo] ${done}/${live} done · ${inProgress} in progress`;
  const lines = store.items.map(formatTodoLine);
  return [header, ...lines].join("\n");
}

export function formatActiveTodosForPrompt(items: readonly TodoItem[]): string {
  const active = items.filter((i) => i.status === "pending" || i.status === "in_progress");
  if (!active.length) return "";
  const shown = active.slice(0, TODO_PROMPT_MAX_ITEMS);
  const extra = active.length - shown.length;
  const done = items.filter((i) => i.status === "completed").length;
  const live = items.filter((i) => i.status !== "cancelled").length;
  const lines = [
    `[todo] ${done}/${live} done · ${shown.length} active shown`,
    ...shown.map(formatTodoLine),
  ];
  if (extra > 0) lines.push(`… (+${extra} more — use the todo tool with action "list" to see all)`);
  return lines.join("\n");
}

// Rebuilds state by replaying persisted todo tool calls, so /clear, /rewind
// and compaction of old tool results don't desync the checklist.
export function deriveTodos(messages: readonly Message[]): TodoStore {
  const store = createTodoStore();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const tc of message.tool_calls ?? []) {
      if (tc.function.name !== "todo") continue;
      let args: Record<string, unknown>;
      try {
        args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
      } catch {
        continue;
      }
      try {
        if (args.action === "add" && typeof args.text === "string") {
          addTodo(store, args.text);
        } else if (args.action === "update" && typeof args.id === "number") {
          updateTodo(store, args.id, {
            text: typeof args.text === "string" ? args.text : undefined,
            status: isTodoStatus(args.status) ? args.status : undefined,
          });
        }
      } catch {
        continue;
      }
    }
  }
  return store;
}
