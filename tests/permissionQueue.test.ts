import { describe, expect, it } from "vitest";
import { createPermissionQueue } from "../src/tui/permissionQueue.js";
import type { TuiAction } from "../src/tui/state.js";

const pending = (id: string) => ({
  type: "permission_pending",
  subagentLabel: `general subagent ${id}`,
});
const resolved = { type: "permission_resolved" };

function setup() {
  const turn = new AbortController();
  const actions: TuiAction[] = [];
  const queue = createPermissionQueue(turn.signal, (action) => actions.push(action));
  function child(id: string) {
    const controller = new AbortController();
    const result = queue.enqueue({
      toolName: "bash",
      args: { command: "pwd" },
      subagent: { type: "general", id },
      signal: controller.signal,
    });
    return { controller, result };
  }
  return { turn, actions, queue, first: child("a"), second: child("b") };
}

describe("createPermissionQueue", () => {
  it.each([true, false])("routes opposite answers in order (first: %s)", async (allow) => {
    const { actions, queue, first, second } = setup();
    expect(actions).toMatchObject([pending("a")]);
    queue.answer(allow);
    expect(await first.result).toBe(allow);
    expect(actions).toMatchObject([pending("a"), pending("b")]);
    queue.answer(!allow);
    expect(await second.result).toBe(!allow);
    expect(actions).toMatchObject([pending("a"), pending("b"), resolved]);
  });

  it("denies both children on turn abort despite independent signals", async () => {
    const { turn, actions, first, second } = setup();
    turn.abort();
    expect(await Promise.all([first.result, second.result])).toEqual([false, false]);
    expect(actions).toMatchObject([pending("a"), resolved]);
  });

  it("promotes the next child when the active child aborts", async () => {
    const { actions, queue, first, second } = setup();
    first.controller.abort();
    expect(await first.result).toBe(false);
    expect(actions).toMatchObject([pending("a"), pending("b")]);
    queue.answer(true);
    expect(await second.result).toBe(true);
    expect(actions.at(-1)).toEqual(resolved);
  });

  it("removes an aborted queued child without disturbing the active prompt", async () => {
    const { actions, queue, first, second } = setup();
    second.controller.abort();
    expect(await second.result).toBe(false);
    expect(actions).toMatchObject([pending("a")]);
    queue.answer(true);
    expect(await first.result).toBe(true);
    expect(actions).toMatchObject([pending("a"), resolved]);
  });
});
