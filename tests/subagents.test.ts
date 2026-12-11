import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgent } from "../src/agent/loop.js";
import type { Message, Provider, ProviderResponse } from "../src/agent/types.js";
import { SubagentManager, type SpawnContext } from "../src/subagents/manager.js";
import { getSubagentDefs, parseSubagentFile } from "../src/subagents/registry.js";
import { createInitialState, tuiReducer } from "../src/tui/state.js";

interface CapturedCall {
  model: string;
  messages: Message[];
  toolNames: string[];
}

class RoutingProvider implements Provider {
  calls: CapturedCall[] = [];
  constructor(
    private handler: (req: CapturedCall & { index: number }) => Promise<ProviderResponse> | ProviderResponse,
  ) {}
  async stream(
    model: string,
    messages: Message[],
    tools: { function: { name: string } }[],
    onText: (d: string) => void,
  ): Promise<ProviderResponse> {
    const rec: CapturedCall = {
      model,
      messages: JSON.parse(JSON.stringify(messages)) as Message[],
      toolNames: tools.map((t) => t.function.name),
    };
    this.calls.push(rec);
    const res = await this.handler({ ...rec, index: this.calls.length - 1 });
    if (res.content) onText(res.content);
    return res;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isChildCall = (c: CapturedCall) =>
  typeof c.messages[0]?.content === "string" && c.messages[0].content.includes("subagent of type");

let dir: string;
let manager: SubagentManager;

function makeParent(provider: Provider, overrides: Partial<SpawnContext> = {}): SpawnContext {
  return {
    cwd: dir,
    provider,
    providerId: "fake",
    model: "fake-model",
    getProvider: () => provider,
    permission: async () => false,
    permissionMode: "ask",
    ...overrides,
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-sub-"));
  manager = new SubagentManager({ cwd: dir, env: { ...process.env, BIGO_HOME: path.join(dir, "home") } });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("subagent manager", () => {
  it("explore runs read-only tools in an isolated child and returns a summary", async () => {
    fs.writeFileSync(path.join(dir, "seed.txt"), "seed-body");
    let childCalls = 0;
    const provider = new RoutingProvider((req) => {
      if (!isChildCall(req)) throw new Error("unexpected parent call");
      childCalls++;
      if (childCalls === 1) {
        return {
          content: "",
          toolCalls: [
            {
              id: "c1",
              type: "function",
              function: { name: "read_file", arguments: JSON.stringify({ path: "seed.txt" }) },
            },
          ],
        };
      }
      return { content: "found seed contents", toolCalls: [] };
    });

    const def = manager.getDefs().find((d) => d.id === "explore")!;
    const info = await manager.runForeground(def, "find the seed", "find seed", makeParent(provider));

    expect(info.status).toBe("done");
    expect(info.result).toContain("found seed contents");
    const childTools = provider.calls[0].toolNames;
    expect(childTools).toContain("read_file");
    expect(childTools).not.toContain("bash");
    expect(childTools).not.toContain("write_file");
    expect(childTools).not.toContain("delegate");
    // Child context is fresh: only system + its own task, no parent history.
    expect(provider.calls[0].messages).toHaveLength(2);
  });

  it("emits progress events with the child's current tool activity", async () => {
    fs.writeFileSync(path.join(dir, "seed.txt"), "seed-body");
    let childCalls = 0;
    const provider = new RoutingProvider((req) => {
      if (!isChildCall(req)) throw new Error("unexpected parent call");
      childCalls++;
      return childCalls === 1
        ? {
            content: "",
            toolCalls: [
              {
                id: "c1",
                type: "function",
                function: { name: "read_file", arguments: JSON.stringify({ path: "seed.txt" }) },
              },
            ],
          }
        : { content: "done", toolCalls: [] };
    });
    const events: string[] = [];
    const def = manager.getDefs().find((d) => d.id === "explore")!;
    const info = await manager.runForeground(
      def,
      "find seed",
      "find seed",
      makeParent(provider, {
        onSubagentEvent: (e) => events.push(e.type === "progress" ? `progress:${e.activity}` : e.type),
      }),
    );
    expect(info.status).toBe("done");
    expect(info.activity).toBeUndefined();
    expect(events).toContain("progress:read_file seed.txt");
    expect(events[0]).toBe("start");
    expect(events[events.length - 1]).toBe("done");
  });

  it("background general is restricted to read-only tools with withheld noted", async () => {
    const provider = new RoutingProvider(() => ({ content: "general finding", toolCalls: [] }));
    const def = manager.getDefs().find((d) => d.id === "general")!;
    const handle = manager.spawnBackground(def, "investigate", "investigate", makeParent(provider));
    expect(handle.withheldTools).toEqual(expect.arrayContaining(["write_file", "edit_file", "bash"]));

    const info = await manager.waitForTask(handle.id);
    expect(info.status).toBe("done");
    const childTools = provider.calls[0].toolNames;
    expect(childTools).not.toContain("bash");
    expect(childTools).not.toContain("write_file");
    expect(childTools).toContain("read_file");
  });

  it("runs foreground delegates concurrently", async () => {
    const provider = new RoutingProvider(async () => {
      await sleep(250);
      return { content: "done", toolCalls: [] };
    });
    const def = manager.getDefs().find((d) => d.id === "explore")!;
    const started = Date.now();
    const [a, b] = await Promise.all([
      manager.runForeground(def, "one", "one", makeParent(provider)),
      manager.runForeground(def, "two", "two", makeParent(provider)),
    ]);
    const elapsed = Date.now() - started;
    expect(a.status).toBe("done");
    expect(b.status).toBe("done");
    expect(elapsed).toBeLessThan(450);
  });

  it("caps concurrent background subagents", async () => {
    const capped = new SubagentManager({
      cwd: dir,
      env: { ...process.env, BIGO_HOME: path.join(dir, "home") },
      maxConcurrentBackground: 1,
    });
    const provider = new RoutingProvider(async () => {
      await sleep(300);
      return { content: "done", toolCalls: [] };
    });
    const def = capped.getDefs().find((d) => d.id === "explore")!;
    capped.spawnBackground(def, "one", "one", makeParent(provider));
    expect(() => capped.spawnBackground(def, "two", "two", makeParent(provider))).toThrow(
      /Too many background subagents/,
    );
    capped.cancelAll();
  });
});

describe("loop integration", () => {
  it("injects background completion as a task_notification mid-turn", async () => {
    let parentCalls = 0;
    const provider = new RoutingProvider((req) => {
      if (isChildCall(req)) return { content: "child finding XYZ", toolCalls: [] };
      parentCalls++;
      if (parentCalls === 1) {
        return {
          content: "",
          toolCalls: [
            {
              id: "d1",
              type: "function",
              function: {
                name: "delegate",
                arguments: JSON.stringify({
                  subagent_type: "explore",
                  description: "find xyz",
                  prompt: "find xyz in the repo",
                  background: true,
                }),
              },
            },
          ],
        };
      }
      return { content: "synthesized XYZ", toolCalls: [] };
    });

    const result = await runAgent({
      provider,
      model: "fake-model",
      cwd: dir,
      task: "investigate xyz",
      systemPrompt: "parent prompt",
      permission: async () => false,
      subagentManager: manager,
      getProvider: () => provider,
      providerId: "fake",
      permissionMode: "ask",
    });

    expect(result.text).toBe("synthesized XYZ");
    const parentCallList = provider.calls.filter((c) => !isChildCall(c));
    const withNotification = parentCallList.find((c) =>
      c.messages.some(
        (m) => m.role === "user" && typeof m.content === "string" && m.content.startsWith("<task_notification>"),
      ),
    );
    expect(withNotification).toBeDefined();
    expect(JSON.stringify(withNotification!.messages)).toContain("child finding XYZ");
    const delegateResult = result.messages.find(
      (m) => m.role === "tool" && m.name === "delegate",
    );
    expect(delegateResult?.content).toContain("Background subagent");
  });
});

describe("custom agent definitions", () => {
  it("parses markdown frontmatter (tools list, model, maxSteps, body)", () => {
    const def = parseSubagentFile(
      [
        "---",
        "description: Reviews code carefully",
        "tools: [read_file, grep]",
        "model: cheap-model",
        "provider: openrouter",
        "maxSteps: 9",
        "background: true",
        "---",
        "",
        "Review the diff and report findings.",
      ].join("\n"),
      "reviewer",
      "project",
    );
    expect(def).toMatchObject({
      id: "reviewer",
      description: "Reviews code carefully",
      tools: ["read_file", "grep"],
      model: "cheap-model",
      providerId: "openrouter",
      maxSteps: 9,
      backgroundDefault: true,
    });
    expect(def.systemPrompt).toContain("Review the diff");
  });

  it("project definitions override global, which override built-ins", () => {
    const bigoHome = path.join(dir, "home");
    fs.mkdirSync(path.join(bigoHome, "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(bigoHome, "agents", "explore.md"),
      "---\ndescription: Custom global explore\n---\nGlobal body",
    );
    fs.mkdirSync(path.join(dir, ".bigo", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".bigo", "agents", "reviewer.md"),
      "---\ndescription: Local reviewer\ntools:\n  - read_file\n  - grep\n---\nLocal body",
    );
    const env = { ...process.env, BIGO_HOME: bigoHome };
    const defs = getSubagentDefs(dir, env);
    expect(defs.find((d) => d.id === "explore")?.description).toBe("Custom global explore");
    expect(defs.find((d) => d.id === "reviewer")).toMatchObject({
      description: "Local reviewer",
      tools: ["read_file", "grep"],
      source: "project",
    });
    expect(defs.find((d) => d.id === "general")?.source).toBe("builtin");
  });
});

describe("tui reducer subagent entries", () => {
  it("tracks start/done and keeps running subagents live across turn end", () => {
    let s = tuiReducer(createInitialState(), { type: "submit", text: "investigate" });
    s = tuiReducer(s, {
      type: "subagent_start",
      taskId: "explore-1",
      subagentType: "explore",
      description: "find xyz",
    });
    s = tuiReducer(s, {
      type: "subagent_progress",
      taskId: "explore-1",
      activity: "read_file src/auth.ts",
    });
    expect(s.active[1]).toMatchObject({ kind: "subagent", activity: "read_file src/auth.ts" });
    s = tuiReducer(s, {
      type: "turn_done",
      usage: { promptTokens: 1, completionTokens: 1 },
    });
    // Parent turn ended but the subagent is still running: card stays live.
    expect(s.entries.some((e) => e.kind === "user")).toBe(true);
    expect(s.active).toHaveLength(1);
    expect(s.active[0]).toMatchObject({ kind: "subagent", status: "running" });

    s = tuiReducer(s, { type: "subagent_done", taskId: "explore-1", status: "done", result: "found it" });
    expect(s.active[0]).toMatchObject({ kind: "subagent", status: "done", result: "found it" });
  });
});
