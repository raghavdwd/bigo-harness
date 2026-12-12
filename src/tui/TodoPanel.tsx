import { Box, Text } from "ink";
import type { TodoItem, TodoStore } from "../todo.js";
import { ICONS } from "./icons.js";
import { useTheme } from "./theme.js";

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
  const maxLines = 6;
  const shown = active.slice(0, maxLines);
  const extra = active.length - shown.length;
  return (
    <Box flexDirection="column" marginTop={1} paddingX={1} width={width}>
      <Text>
        <Text color={c.info} aria-hidden>{ICONS.tasks} </Text>
        <Text color={c.text}>{`Tasks ${done}/${live}`}</Text>
      </Text>
      {shown.map((item) => {
        const inProgress = item.status === "in_progress";
        return (
          <Text key={item.id} color={inProgress ? c.info : c.muted} wrap="truncate-end">
            <Text aria-label={inProgress ? "In progress" : "Pending"}>
              {inProgress ? ICONS.inProgress : ICONS.pending}
            </Text>{" "}{item.text}
          </Text>
        );
      })}
      {extra > 0 ? <Text color={c.muted}>{`… (+${extra} more)`}</Text> : null}
    </Box>
  );
}
