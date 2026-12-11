import { Box, Text } from "ink";
import type { TodoItem, TodoStatus, TodoStore } from "../todo.js";
import { useTheme } from "./theme.js";

const GLYPH: Record<TodoStatus, string> = {
  pending: "○",
  in_progress: "▶",
  completed: "✓",
  cancelled: "✗",
};

export function todoProgress(input: TodoStore | readonly TodoItem[]): { done: number; live: number } {
  const items: readonly TodoItem[] = Array.isArray(input) ? input : (input as TodoStore).items;
  return {
    done: items.filter((i) => i.status === "completed").length,
    live: items.filter((i) => i.status !== "cancelled").length,
  };
}

export function TodoPanel({ store, width }: { store: TodoStore; width: number }) {
  const theme = useTheme();
  const c = theme.colors;
  if (!store.items.length) return null;
  const { done, live } = todoProgress(store);
  const active = store.items.filter((i) => i.status === "pending" || i.status === "in_progress");
  const current = active.find((i) => i.status === "in_progress") ?? active[0];
  const maxLines = 6;
  const shown = active.slice(0, maxLines);
  const extra = active.length - shown.length;
  const colorFor = (status: TodoStatus) =>
    status === "completed" ? c.success : status === "in_progress" ? c.info : status === "cancelled" ? c.error : c.muted;
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text>
        <Text color={c.warning}>{"☑ "}</Text>
        <Text color={c.text}>{`${done}/${live}`}</Text>
      </Text>
      {shown.map((item) => (
        <Text key={item.id} color={colorFor(item.status)} wrap="truncate-end">
          {`${item.id === current?.id ? "▸" : " "} ${GLYPH[item.status]} ${item.text}`}
        </Text>
      ))}
      {extra > 0 ? <Text color={c.muted}>{`… (+${extra} more)`}</Text> : null}
    </Box>
  );
}
