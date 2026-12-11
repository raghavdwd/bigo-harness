import { describe, expect, it } from "vitest";
import {
  addTodo,
  createTodoStore,
  deriveTodos,
  formatActiveTodosForPrompt,
  formatTodos,
  updateTodo,
} from "../src/todo.js";
import { TODO_MAX_ITEMS } from "../src/config/constants.js";
import type { Message } from "../src/agent/types.js";

const msg = (args: unknown, name = "todo"): Message => ({
  role: "assistant",
  content: null,
  tool_calls: [{
    id: "c1",
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  }],
});

describe("todo store", () => {
  it("adds items with stable ids and formats them", () => {
    const store = createTodoStore();
    const a = addTodo(store, "Read loop.ts");
    const b = addTodo(store, "Add todo tool");
    expect(a.id).toBe(1);
    expect(b.id).toBe(2);
    updateTodo(store, 2, { status: "in_progress" });
    expect(formatTodos(store)).toBe([
      "[todo] 0/2 done · 1 in progress",
      "#1 ○ pending Read loop.ts",
      "#2 ▶ in_progress Add todo tool",
    ].join("\n"));
  });

  it("keeps ids stable after cancel and rejects changes to cancelled items", () => {
    const store = createTodoStore();
    addTodo(store, "a");
    addTodo(store, "b");
    updateTodo(store, 1, { status: "cancelled" });
    const c = addTodo(store, "c");
    expect(c.id).toBe(3);
    expect(() => updateTodo(store, 1, { status: "pending" })).toThrow(/cancelled/);
    expect(formatTodos(store)).toContain("#1 ✗ cancelled a");
  });

  it("throws on unknown id and empty text", () => {
    const store = createTodoStore();
    expect(() => addTodo(store, "   ")).toThrow(/empty/);
    expect(() => updateTodo(store, 99, { status: "completed" })).toThrow(/No todo item #99/);
  });

  it("enforces the active item cap", () => {
    const store = createTodoStore();
    for (let i = 0; i < TODO_MAX_ITEMS; i++) addTodo(store, `item ${i + 1}`);
    expect(() => addTodo(store, "one too many")).toThrow(/full/);
    updateTodo(store, 1, { status: "cancelled" });
    expect(addTodo(store, "fits now").id).toBe(TODO_MAX_ITEMS + 1);
  });

  it("returns empty prompt format when nothing is active", () => {
    const store = createTodoStore();
    addTodo(store, "done thing");
    updateTodo(store, 1, { status: "completed" });
    expect(formatActiveTodosForPrompt(store.items)).toBe("");
    expect(formatTodos(createTodoStore())).toContain("(empty)");
  });

  it("caps the prompt format and notes the remainder", () => {
    const store = createTodoStore();
    for (let i = 0; i < 25; i++) addTodo(store, `item ${i + 1}`);
    const out = formatActiveTodosForPrompt(store.items);
    const lines = out.split("\n");
    expect(lines[0]).toContain("20 active shown");
    expect(lines).toHaveLength(22);
    expect(lines[lines.length - 1]).toContain("(+5 more");
  });
});

describe("deriveTodos", () => {
  it("replays add/update calls and ignores other tools and bad JSON", () => {
    const store = deriveTodos([
      msg({ action: "add", text: "Read loop.ts" }),
      msg({ action: "add", text: "Add todo tool" }),
      msg({ action: "update", id: 2, status: "in_progress" }),
      msg({ path: "x.ts" }, "read_file"),
      { role: "assistant", content: null, tool_calls: [{ id: "bad", type: "function", function: { name: "todo", arguments: "{nope" } }] },
      msg({ action: "list" }),
      msg({ action: "update", id: 1, status: "completed" }),
    ]);
    expect(formatTodos(store)).toBe([
      "[todo] 1/2 done · 1 in progress",
      "#1 ✓ completed Read loop.ts",
      "#2 ▶ in_progress Add todo tool",
    ].join("\n"));
  });

  it("skips updates for unknown ids without throwing", () => {
    const store = deriveTodos([
      msg({ action: "update", id: 42, status: "completed" }),
      msg({ action: "add", text: "real" }),
    ]);
    expect(store.items).toHaveLength(1);
    expect(store.items[0].id).toBe(1);
  });
});
