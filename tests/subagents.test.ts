import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgent } from "../src/agent/loop.js";
import { createCostLedger, type Message, type Provider, type ProviderResponse } from "../src/agent/types.js";
import { SubagentManager, type SpawnContext } from "../src/subagents/manager.js";
import { subagentStatus } from "../src/tools/subagentStatus.js";
import { delegate } from "../src/tools/delegate.js";
import { getToolDefinitions } from "../src/tools/registry.js";
import { getSubagentDefs, parseFrontmatter, parseSubagentFile } from "../src/subagents/registry.js";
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

describe("shared --max-cost budget", () => {
  const pricedRead = (id: string, costUsd: number): ProviderResponse => ({
    content: "",
    toolCalls: [{
      id,
      type: "function" as const,
      function: { name: "read_file", arguments: JSON.stringify({ path: "missing.txt" }) },
    }],
    usage: { promptTokens: 10, completionTokens: 5, costUsd },
  });
  const childCalls = (provider: RoutingProvider) => provider.calls.filter(isChildCall).length;

  it("stops a foreground child once its spend crosses the shared cap, counted once", async () => {
    const provider = new RoutingProvider(async (req) => {
      if (!isChildCall(req)) throw new Error("unexpected parent call");
      await sleep(5);
      return pricedRead("c1", 0.02);
    });
    const ledger = createCostLedger(0.01);
    const def = manager.getDefs().find((d) => d.id === "explore")!;
    const info = await manager.runForeground(def, "look", "look", makeParent(provider, { costLedger: ledger }));

    expect(childCalls(provider)).toBe(1);
    expect(info.result).toContain("cost budget");
    expect(ledger.spendUsd).toBeCloseTo(0.02);
  });

  it("counts concurrent children once each and starts no further calls after the overrun", async () => {
    const provider = new RoutingProvider(async (req) => {
      if (!isChildCall(req)) throw new Error("unexpected parent call");
      await sleep(10);
      return pricedRead(`c${req.index}`, 0.02);
    });
    const ledger = createCostLedger(0.01);
    const def = manager.getDefs().find((d) => d.id === "explore")!;
    const parent = makeParent(provider, { costLedger: ledger });
    const [a, b] = await Promise.all([
      manager.runForeground(def, "one", "one", parent),
      manager.runForeground(def, "two", "two", parent),
    ]);

    expect(a.result).toContain("cost budget");
    expect(b.result).toContain("cost budget");
    expect(childCalls(provider)).toBe(2);
    expect(ledger.spendUsd).toBeCloseTo(0.04);
  });

  it("stops a background child at the cap and blocks later siblings on the same ledger", async () => {
    const provider = new RoutingProvider(async (req) => {
      if (!isChildCall(req)) throw new Error("unexpected parent call");
      await sleep(5);
      return pricedRead(`c${req.index}`, 0.02);
    });
    const ledger = createCostLedger(0.01);
    const def = manager.getDefs().find((d) => d.id === "explore")!;
    const parent = makeParent(provider, { costLedger: ledger });
    const handle = manager.spawnBackground(def, "bg", "bg", parent);
    const info = await manager.waitForTask(handle.id);
    expect(info.result).toContain("cost budget");
    expect(childCalls(provider)).toBe(1);

    const sibling = await manager.runForeground(def, "later", "later", parent);
    expect(sibling.result).toContain("cost budget");
    expect(childCalls(provider)).toBe(1);
    expect(ledger.spendUsd).toBeCloseTo(0.02);
  });

  it("stops the parent without another model step after a foreground delegate crosses the cap", async () => {
    let parentCalls = 0;
    const provider = new RoutingProvider(async (req) => {
      await sleep(5);
      if (isChildCall(req)) return pricedRead("c1", 0.02);
      parentCalls++;
      return {
        content: "delegating",
        toolCalls: [{
          id: "d1",
          type: "function" as const,
          function: {
            name: "delegate",
            arguments: JSON.stringify({ subagent_type: "explore", description: "look", prompt: "look around", background: false }),
          },
        }],
        usage: { promptTokens: 10, completionTokens: 5, costUsd: 0.005 },
      };
    });
    const result = await runAgent({
      provider,
      model: "fake-model",
      cwd: dir,
      task: "investigate",
      systemPrompt: "parent prompt",
      permission: async () => false,
      maxCostUsd: 0.01,
      subagentManager: manager,
      getProvider: () => provider,
      providerId: "fake",
      permissionMode: "ask",
    });

    expect(parentCalls).toBe(1);
    expect(childCalls(provider)).toBe(1);
    expect(result.text).toContain("cost budget");
  });
});

describe("subagent step limits, status, and steering", () => {
  const toolcallProvider = (counter: { n: number }) =>
    new RoutingProvider((req) => {
      if (!isChildCall(req)) throw new Error("unexpected parent call");
      counter.n++;
      return {
        content: "",
        toolCalls: [
          {
            id: `c${counter.n}`,
            type: "function" as const,
            function: {
              name: "read_file",
              arguments: JSON.stringify({ path: `f${counter.n}.txt` }),
            },
          },
        ],
      };
    });

  it("foreground subagent asks Yes/No at the step limit and continues on Yes", async () => {
    const counter = { n: 0 };
    const provider = toolcallProvider(counter);
    const answers = ["Yes", "No"];
    const questions: string[] = [];
    const askQuestion = async (req: { question: string }) => {
      questions.push(req.question);
      return answers.shift() ?? "No";
    };
    const def = { ...manager.getDefs().find((d) => d.id === "general")!, maxSteps: 2 };
    const info = await manager.runForeground(def, "keep reading", "loop forever", makeParent(provider, { askQuestion }));
    expect(questions).toHaveLength(2);
    expect(questions[0]).toContain("general");
    expect(questions[0]).toContain("step limit");
    expect(counter.n).toBeGreaterThan(2);
    expect(info.result).toContain("max steps");
  });

  it("background subagent stops at the step limit without asking", async () => {
    const counter = { n: 0 };
    const provider = toolcallProvider(counter);
    let asked = 0;
    const askQuestion = async () => {
      asked++;
      return "Yes";
    };
    const def = { ...manager.getDefs().find((d) => d.id === "general")!, maxSteps: 2 };
    manager.spawnBackground(def, "keep reading", "loop forever", makeParent(provider, { askQuestion }));
    const info = await manager.waitForTask("general-1");
    expect(asked).toBe(0);
    expect(info.result).toContain("max steps");
    expect(manager.getTaskStatus("general-1")?.toolCalls).toBeGreaterThan(0);
  });

  it("subagent_status reports progress and is main-agent only", async () => {
    const provider = new RoutingProvider((req) =>
      isChildCall(req) ? { content: "child done", toolCalls: [] } : { content: "", toolCalls: [] },
    );
    const parent = makeParent(provider);
    const def = manager.getDefs().find((d) => d.id === "general")!;
    await manager.runForeground(def, "quick job", "quick job", parent);

    const ctx = { cwd: dir, subagents: { manager, parent } };
    const text = await subagentStatus.execute({ task_id: "general-1" }, ctx);
    expect(text).toContain("general-1");
    expect(text).toContain("done");
    expect(text).toContain("child done");
    await expect(subagentStatus.execute({ task_id: "nope-9" }, ctx)).rejects.toThrow(/Unknown subagent task/);
    await expect(subagentStatus.execute({}, { cwd: dir })).rejects.toThrow(/main agent/);

    const depth1 = getToolDefinitions({ agentDepth: 1 }).map((t) => t.function.name);
    expect(depth1).not.toContain("delegate");
    expect(depth1).not.toContain("subagent_status");
    const depth0 = getToolDefinitions({ agentDepth: 0 }).map((t) => t.function.name);
    expect(depth0).toContain("subagent_status");
  });

  it("delegate tool description states when to delegate (and when not to)", () => {
    expect(delegate.description).toContain("Use delegate instead of exploring everything yourself");
    expect(delegate.description).toContain("broad research across many files or areas");
    expect(delegate.description).toContain("2+ independent facets");
    expect(delegate.description).toContain("Do not delegate trivial lookups, single-file changes");
  });

  it("loop injects steering messages typed mid-turn at the next step", async () => {
    fs.writeFileSync(path.join(dir, "seed.txt"), "seed");
    let calls = 0;
    let drained = false;
    const provider: Provider = {
      async stream(_m, messages) {
        calls++;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "c1",
                type: "function" as const,
                function: { name: "read_file", arguments: JSON.stringify({ path: "seed.txt" }) },
              },
            ],
          };
        }
        const steered = messages.some(
          (m) => m.role === "user" && typeof m.content === "string" && m.content.includes("STEER-ME"),
        );
        return { content: steered ? "steered ok" : "missed", toolCalls: [] };
      },
    };
    const result = await runAgent({
      provider,
      model: "fake",
      cwd: dir,
      task: "start",
      systemPrompt: "s",
      permission: async () => false,
      readFiles: new Set(),
      getSteeringMessages: () => {
        if (drained) return [];
        drained = true;
        return [{ role: "user", content: "STEER-ME: focus on auth" }];
      },
    });
    expect(result.text).toBe("steered ok");
    expect(result.messages.some((m) => m.content?.includes("STEER-ME"))).toBe(true);
  });
});

describe("parseFrontmatter block scalars (#33)", () => {
  it("folds a >- description and preserves body", () => {
    const { fields, body } = parseFrontmatter(
      ["---", "name: abc", "description: >-", "  Useful for UI", "  design", "---", "Body"].join("\n"),
    );
    expect(fields.description).toBe("Useful for UI design");
    expect(fields.name).toBe("abc");
    expect(body).toBe("Body");
  });

  it("supports >, | and |- with following fields", () => {
    for (const [marker, expected] of [
      [">", "Useful for UI design"],
      ["|", "Useful for UI\ndesign"],
      ["|-", "Useful for UI\ndesign"],
    ] as const) {
      const { fields, body } = parseFrontmatter(
        ["---", `description: ${marker}`, "  Useful for UI", "  design", "name: after", "---", "Body text", "second line"].join("\n"),
      );
      expect(fields.description).toBe(expected);
      expect(fields.name).toBe("after");
      expect(body).toBe("Body text\nsecond line");
    }
  });

  it("keeps single-line values and list fields working", () => {
    const { fields, body } = parseFrontmatter(
      ["---", "description: One line", "tools:", "  - read_file", "  - grep", "---", "B"].join("\n"),
    );
    expect(fields.description).toBe("One line");
    expect(fields.tools).toBe(",read_file,grep");
    expect(body).toBe("B");
  });

  it("block scalar does not advertise a YAML marker for skills/subagents", () => {
    const def = parseSubagentFile(
      ["---", "description: >-", "  Reviews code", "  carefully", "---", "System body"].join("\n"),
      "reviewer",
      "project",
    );
    expect(def.description).toBe("Reviews code carefully");
    expect(def.systemPrompt).toBe("System body");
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
