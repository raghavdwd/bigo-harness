import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgent } from "../src/agent/loop.js";
import type { Provider } from "../src/agent/types.js";
import { BackgroundTaskManager } from "../src/tools/background.js";
import { bash } from "../src/tools/bash.js";

let dir: string;
let manager: BackgroundTaskManager;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-bg-"));
  manager = new BackgroundTaskManager();
});
afterEach(() => {
  manager.shutdownSync();
  fs.rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("BackgroundTaskManager", () => {
  it("foreground command runs to completion normally", async () => {
    const { foregroundPromise } = manager.spawnBash({
      command: "printf done-marker",
      cwd: dir,
      env: process.env,
      timeoutMs: 10_000,
      background: false,
    });
    const out = await foregroundPromise!;
    expect(out).toContain("done-marker");
    expect(out).toContain("exit 0");
    expect(manager.drainNotifications()).toEqual([]);
    expect(manager.get("bash-1")?.status).toBe("done");
  });

  it("detach resolves the foreground promise early and keeps the process running", async () => {
    const { id, foregroundPromise } = manager.spawnBash({
      command: "printf early; sleep 0.4; printf late",
      cwd: dir,
      env: process.env,
      timeoutMs: 10_000,
      background: false,
    });
    await sleep(150);
    expect(manager.backgroundForeground()).toBe(id);
    const fg = await foregroundPromise!;
    expect(fg).toContain("moved to background");
    expect(manager.get(id)?.status).toBe("running");
    await manager.waitForAll();
    const infos = manager.list();
    expect(infos[0].status).toBe("done");
    expect(infos[0].output).toContain("late");
    const notes = manager.drainNotifications();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("<bash_notification>");
    expect(notes[0]).toContain(id);
    expect(notes[0]).toContain("late");
  });

  it("agent-started background task notifies on completion", async () => {
    const { id, foregroundPromise } = manager.spawnBash({
      command: "printf bg-done",
      cwd: dir,
      env: process.env,
      timeoutMs: null,
      background: true,
    });
    expect(foregroundPromise).toBeUndefined();
    await manager.waitForAll();
    expect(manager.hasNotifications()).toBe(true);
    const notes = manager.drainNotifications();
    expect(manager.hasNotifications()).toBe(false);
    expect(notes[0]).toContain(id);
    expect(notes[0]).toContain("bg-done");
    expect(notes[0]).toContain("exit 0");
  });

  it("kill terminates a background task and reports the signal", async () => {
    const { id } = manager.spawnBash({
      command: "sleep 30",
      cwd: dir,
      env: process.env,
      timeoutMs: null,
      background: true,
    });
    expect(manager.kill(id)).toBe(true);
    await manager.waitForAll();
    expect(manager.get(id)?.status).toBe("error");
    expect(manager.drainNotifications()[0]).toContain("SIGTERM");
    expect(manager.kill(id)).toBe(false);
  });

  it("foreground timeout kills the process", async () => {
    const started = Date.now();
    const { foregroundPromise } = manager.spawnBash({
      command: "sleep 30",
      cwd: dir,
      env: process.env,
      timeoutMs: 150,
      background: false,
    });
    const out = await foregroundPromise!;
    expect(out).toContain("killed by SIGKILL");
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("bash tool background support", () => {
  it("run_in_background returns immediately with the task id", async () => {
    const out = await bash.execute(
      { command: "printf tool-bg", run_in_background: true },
      { cwd: dir, backgroundTasks: manager },
    );
    expect(out).toContain("started in background as bash-1");
    await manager.waitForAll();
    expect(manager.drainNotifications()[0]).toContain("tool-bg");
  });

  it("loop injects the completion notification at the next step boundary", async () => {
    let calls = 0;
    const provider: Provider = {
      async stream() {
        calls++;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "b1",
                type: "function" as const,
                function: {
                  name: "bash",
                  arguments: JSON.stringify({ command: "sleep 0.3; printf bg-hello", run_in_background: true }),
                },
              },
            ],
          };
        }
        if (calls === 2) {
          await sleep(600); // let the background task finish meanwhile
          return {
            content: "",
            toolCalls: [
              {
                id: "b2",
                type: "function" as const,
                function: { name: "bash", arguments: JSON.stringify({ command: "printf step2" }) },
              },
            ],
          };
        }
        return { content: "saw notification", toolCalls: [] };
      },
    };
    const seen: string[] = [];
    const result = await runAgent({
      provider,
      model: "fake",
      cwd: dir,
      task: "run bg then check",
      systemPrompt: "s",
      permission: async () => true,
      readFiles: new Set(),
      backgroundTasks: manager,
      onToolResult: (name, text) => seen.push(`${name}:${text.slice(0, 60)}`),
    });
    expect(result.text).toBe("saw notification");
    expect(result.messages.some((m) => m.content?.includes("<bash_notification>") && m.content.includes("bg-hello"))).toBe(
      true,
    );
  });

  it("empty task (notification wake-up) appends no synthetic user message", async () => {
    const seen: Array<{ role: string; content: string | null }> = [];
    const provider: Provider = {
      async stream(_m, messages) {
        seen.push(...messages.map((m) => ({ role: m.role, content: m.content })));
        return { content: "woke", toolCalls: [] };
      },
    };
    const result = await runAgent({
      provider,
      model: "fake",
      cwd: dir,
      task: "",
      systemPrompt: "s",
      history: [
        { role: "user", content: "earlier ask" },
        { role: "assistant", content: "earlier answer" },
        { role: "user", content: "<bash_notification>bash-1 done</bash_notification>" },
      ],
      permission: async () => false,
      readFiles: new Set(),
    });
    expect(result.text).toBe("woke");
    expect(seen.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(seen.at(-1)?.content).toContain("<bash_notification>");
  });
});
