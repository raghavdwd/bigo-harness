import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compactMessagesForContext, runAgent } from "../src/agent/loop.js";
import type { Message, Provider, ProviderResponse } from "../src/agent/types.js";
import { SessionStore } from "../src/session.js";
import { createTodoStore, formatTodos } from "../src/todo.js";
import { bash, bashReadPaths, isBashVerificationCommand, isReadOnlyBashCommand } from "../src/tools/bash.js";

class FakeProvider implements Provider {
  constructor(private queue: ProviderResponse[]) {}
  async stream(_model: string, _messages: never, _tools: never, onText: (d: string) => void) {
    const next = this.queue.shift();
    if (!next) throw new Error("FakeProvider queue exhausted");
    if (next.content) onText(next.content);
    return next;
  }
}

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-loop-")));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const base = () => ({
  model: "fake",
  cwd: dir,
  systemPrompt: "test system prompt",
});

describe("plan triangulation", () => {
  it("flags active todos and changed files at completion", async () => {
    const todos = createTodoStore();
    const { addTodo } = await import("../src/todo.js"); addTodo(todos, "Finish feature");
    const provider = new FakeProvider([
      { content: "", toolCalls: [{ id: "w1", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "a.ts", content: "x" }) } }] },
      { content: "done claiming", toolCalls: [] },
    ]);
    const result = await runAgent({ ...base(), provider, task: "work", permission: async () => true, todos });
    expect(result.text).toContain("[plan triangulation");
    expect(result.text).toContain("a.ts");
    expect(result.text).toContain("Finish feature");
  });
  it("allows completed todos for work that needs no project edits", async () => {
    const todos = createTodoStore();
    const { addTodo, updateTodo } = await import("../src/todo.js");
    const item = addTodo(todos, "Inspect and report");
    updateTodo(todos, item.id, { status: "completed" });
    const provider = new FakeProvider([{ content: "done", toolCalls: [] }]);
    const result = await runAgent({ ...base(), provider, task: "inspect", permission: async () => true, todos });
    expect(result.text).toBe("done");
  });
});

describe("small-model profile", () => {
  it("detects small models by name/env", async () => {
    const { isSmallModel } = await import("../src/agent/loop.js");
    expect(isSmallModel("qwen2.5-coder-7b-instruct")).toBe(true);
    expect(isSmallModel("meta-llama-3.1-8b-instruct")).toBe(true);
    expect(isSmallModel("gpt-5")).toBe(false);
  });
  it("runs parallel-safe calls sequentially", async () => {
    const order: string[] = [];
    const provider: Provider = { async stream(_m, messages) {
      const blob = JSON.stringify(messages);
      if (blob.includes("a.txt") && blob.includes("b.txt")) return { content: "done small", toolCalls: [] };
      return { content: "", toolCalls: [
        { id: "r1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) } },
        { id: "r2", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "b.txt" }) } },
      ]};
    }};
    fs.writeFileSync(path.join(dir, "a.txt"), "A"); fs.writeFileSync(path.join(dir, "b.txt"), "B");
    const result = await runAgent({ ...base(), provider, task: "read both", permission: async () => true, smallModel: true });
    expect(result.text).toBe("done small");
  });
});

describe("completion gate", () => {
  const writeCall = (id: string, file: string) => ({
    id, type: "function" as const,
    function: { name: "write_file", arguments: JSON.stringify({ path: file, content: "x" }) },
  });
  const bashCall = (id: string, command: string, verification?: boolean) => ({
    id, type: "function" as const,
    function: { name: "bash", arguments: JSON.stringify({ command, verification }) },
  });

  it("blocks the final answer after a mutation until verification passes", async () => {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { typecheck: "true" } }));
    const provider = new FakeProvider([{ content: "", toolCalls: [writeCall("w1", "a.ts")] }, { content: "done?", toolCalls: [] }, { content: "", toolCalls: [bashCall("b1", "npm run typecheck")] }, { content: "verified done", toolCalls: [] }]);
    const result = await runAgent({ ...base(), provider, task: "change and verify", permission: async () => true, requireVerification: true });
    expect(result.text).toBe("verified done");
    expect(result.messages.some((m) => m.role === "user" && String(m.content).includes("[completion gate]"))).toBe(true);
  });

  it("accepts the first final answer after read-only Git inspection", async () => {
    const command = [
      "git status --short",
      "echo '--- diff ---'",
      "git diff --cached --stat",
      "git log -1 --oneline",
      "git rev-parse HEAD 2>/dev/null",
      "git stash list",
    ].join("; ");
    const provider = new FakeProvider([
      { content: "", toolCalls: [bashCall("b1", command)] },
      { content: "Inspection complete", toolCalls: [] },
    ]);
    const stream = vi.spyOn(provider, "stream");
    const result = await runAgent({ ...base(), provider, task: "inspect Git state", permission: async () => true, requireVerification: true });
    expect(result.text).toBe("Inspection complete");
    expect(stream).toHaveBeenCalledTimes(2);
  });

  it("accepts a custom scratchpad check once, including inspection after the check", async () => {
    const cwd = path.join(dir, "project");
    const scratchDir = path.join(dir, "scratch");
    fs.mkdirSync(cwd);
    const target = path.join(scratchDir, "output.txt");
    const file = '"' + target.replaceAll("\\", "/") + '"';
    const provider = new FakeProvider([
      { content: "", toolCalls: [bashCall("generate", `printf demo > ${file}`)] },
      { content: "", toolCalls: [bashCall("check", `node -e "if (require('node:fs').readFileSync(process.argv[1], 'utf8') !== 'demo') process.exit(1)" ${file}`, true)] },
      { content: "", toolCalls: [bashCall("inspect", `ls -l ${file}`)] },
      { content: "verified", toolCalls: [] },
    ]);
    const result = await runAgent({ ...base(), cwd, scratchDir, provider, task: "make a demo", permission: async () => true, requireVerification: true });
    expect(result.text).toBe("verified");
    expect(fs.readFileSync(target, "utf8")).toBe("demo");
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  it("requires a fresh check after another write and rejects a failed check that prints a passing status", async () => {
    const provider = new FakeProvider([
      { content: "", toolCalls: [writeCall("w1", "artifact.txt")] },
      { content: "", toolCalls: [bashCall("first-check", "test -s artifact.txt")] },
      { content: "", toolCalls: [writeCall("w2", "revised.txt")] },
      { content: "", toolCalls: [bashCall("check", "printf '[exit 0]\\n'; exit 1", true)] },
      { content: "done", toolCalls: [] },
      { content: "", toolCalls: [bashCall("retry", "test -s revised.txt")] },
      { content: "verified", toolCalls: [] },
    ]);
    const result = await runAgent({ ...base(), provider, task: "verify an artifact", permission: async () => true, requireVerification: true });
    expect(result.text).toBe("verified");
    expect(result.messages.filter((message) => message.role === "user" && message.content.startsWith("[completion gate]"))).toHaveLength(1);
  });

  it("recognizes inline Python assertions and ignores quoted or bypassed test commands", () => {
    expect(isBashVerificationCommand("python - <<'PY'\nwith open('artifact.txt') as f:\n    assert f.read() == 'demo'\nPY")).toBe(true);
    expect(isBashVerificationCommand("python - <<'PY'\nprint('PASS')\nPY")).toBe(false);
    expect(isBashVerificationCommand("python3 -m unittest")).toBe(true);
    expect(isBashVerificationCommand("printf 'npm test'")).toBe(false);
    expect(isBashVerificationCommand("npm test || true")).toBe(false);
    expect(isBashVerificationCommand("npm run ci")).toBe(true);
    expect(isBashVerificationCommand("npm ci")).toBe(false);
  });

  it("flags unverified completion after nudges are exhausted", async () => {
    const provider = new FakeProvider([{ content: "", toolCalls: [writeCall("w1", "a.ts")] }, { content: "done", toolCalls: [] }, { content: "done", toolCalls: [] }, { content: "done", toolCalls: [] }]);
    const result = await runAgent({ ...base(), provider, task: "change only", permission: async () => true, requireVerification: true });
    expect(result.text).toContain("never verified");
  });

  it("is off by default", async () => {
    const provider = new FakeProvider([{ content: "", toolCalls: [writeCall("w1", "a.ts")] }, { content: "done", toolCalls: [] }]);
    const result = await runAgent({ ...base(), provider, task: "change only", permission: async () => true });
    expect(result.text).toBe("done");
  });
});

describe("permission interruption", () => {
  it.each(["pending", "approved"])("stops before executing a %s write or prompting again", async (state) => {
    const controller = new AbortController();
    const provider = new FakeProvider([{
      content: "",
      toolCalls: ["one", "two"].map((id) => ({
        id, type: "function" as const,
        function: { name: "write_file", arguments: JSON.stringify({ path: id, content: id }) },
      })),
    }]);
    const permission = vi.fn(() => {
      queueMicrotask(() => controller.abort());
      return state === "pending" ? new Promise<boolean>(() => {}) : Promise.resolve(true);
    });
    const result = await runAgent({ ...base(), provider, task: "write", permission, signal: controller.signal });
    expect(permission).toHaveBeenCalledTimes(1);
    expect(result.interrupted).toBe(true);
    expect(result.messages.filter((m) => m.role === "tool").map((m) => m.content))
      .toEqual(["[interrupted]", "[interrupted]"]);
    expect(fs.readdirSync(dir)).toEqual([]);
  }, 1000);
});

describe("step limit checkpoints", () => {
  const unfinished = (step: number): ProviderResponse => ({
    content: "",
    toolCalls: [{
      id: `read-${step}`,
      type: "function",
      function: { name: "read_file", arguments: JSON.stringify({ path: `missing-${step}.txt` }) },
    }],
  });

  it("pauses after 25 tool rounds and grants another batch on Yes", async () => {
    const provider = new FakeProvider([
      ...Array.from({ length: 25 }, (_, index) => unfinished(index + 1)),
      { content: "Finished", toolCalls: [] },
    ]);
    const onToolResult = vi.fn();
    const confirmContinuation = vi.fn(async () => {
      expect(onToolResult).toHaveBeenCalledTimes(25);
      return "Yes";
    });
    const result = await runAgent({
      ...base(), provider, task: "keep working", permission: async () => true, maxSteps: 25, confirmContinuation, onToolResult,
    });
    expect(confirmContinuation).toHaveBeenCalledTimes(1);
    expect(confirmContinuation).toHaveBeenCalledWith(expect.objectContaining({
      question: expect.stringContaining("25 steps"), options: ["No", "Yes"], optionsOnly: true,
    }));
    expect(result).toMatchObject({ steps: 26, text: "Finished" });
  });

  it("checks again at the next limit and stops the current loop on No", async () => {
    const provider = new FakeProvider([unfinished(1), unfinished(2), unfinished(3), unfinished(4)]);
    const confirmContinuation = vi.fn<() => Promise<string>>()
      .mockResolvedValueOnce("Yes")
      .mockResolvedValueOnce("No");
    const result = await runAgent({
      ...base(), provider, task: "keep working", permission: async () => true, maxSteps: 2, confirmContinuation,
    });
    expect(confirmContinuation).toHaveBeenCalledTimes(2);
    expect(confirmContinuation).toHaveBeenNthCalledWith(2, expect.objectContaining({ question: expect.stringContaining("4 steps") }));
    expect(result).toMatchObject({ steps: 4, stoppedAtStepLimit: true });
    expect(result.messages.filter((message) => message.role === "tool")).toHaveLength(4);
  });

  it("doesn't prompt when the model gives a final answer at the limit", async () => {
    const confirmContinuation = vi.fn(async () => "Yes");
    const result = await runAgent({
      ...base(), provider: new FakeProvider([{ content: "Done", toolCalls: [] }]),
      task: "finish", permission: async () => true, maxSteps: 1, confirmContinuation,
    });
    expect(confirmContinuation).not.toHaveBeenCalled();
    expect(result.text).toBe("Done");
  });

  it("stops at the limit when there is no interactive handler", async () => {
    const result = await runAgent({
      ...base(), provider: new FakeProvider([unfinished(1)]),
      task: "finish", permission: async () => true, maxSteps: 1,
    });
    expect(result).toMatchObject({ steps: 1, stoppedAtStepLimit: true });
  });

  it("runs unlimited steps by default and with maxSteps 0/Infinity", async () => {
    const confirmContinuation = vi.fn(async () => "No");
    const provider = new FakeProvider([
      ...Array.from({ length: 30 }, (_, index) => unfinished(index + 1)),
      { content: "Finished", toolCalls: [] },
    ]);
    const result = await runAgent({
      ...base(), provider, task: "keep working", permission: async () => true, confirmContinuation,
    });
    expect(confirmContinuation).not.toHaveBeenCalled();
    expect(result).toMatchObject({ steps: 31, text: "Finished" });

    const zero = await runAgent({
      ...base(), provider: new FakeProvider([unfinished(1), { content: "Done", toolCalls: [] }]),
      task: "finish", permission: async () => true, maxSteps: 0,
    });
    expect(zero).toMatchObject({ steps: 2, text: "Done" });
    expect(zero.stoppedAtStepLimit).toBeFalsy();
  });
});

describe("cost budget stop", () => {
  const calls = (ids: string[]): ProviderResponse => ({
    content: "working",
    toolCalls: ids.map((id) => ({
      id,
      type: "function" as const,
      function: { name: "list_files", arguments: "{}" },
    })),
    usage: { promptTokens: 10, completionTokens: 5, costUsd: 0.02 },
  });

  // Every assistant tool call must be followed by exactly one result, in order.
  const expectPaired = (messages: Message[]) => {
    for (let i = 0; i < messages.length; i++) {
      if (messages[i].role !== "assistant") continue;
      for (const call of messages[i].tool_calls ?? []) {
        const result = messages.slice(i + 1).find((m) => m.role === "tool" && m.tool_call_id === call.id);
        expect(result, `no result for ${call.id}`).toBeDefined();
      }
    }
    const results = messages.filter((m) => m.role === "tool");
    expect(results).toHaveLength(messages.flatMap((m) => m.tool_calls ?? []).length);
  };

  it("answers every skipped call instead of leaving it unanswered", async () => {
    const provider = new FakeProvider([calls(["A"])]);
    const result = await runAgent({
      ...base(), provider, task: "list", permission: async () => true, maxCostUsd: 0.01,
    });

    expect(result.text).toContain("cost budget");
    expect(result.text).toContain("pending tool calls not executed");
    const skipped = result.messages.filter((m) => m.role === "tool");
    expect(skipped).toHaveLength(1);
    expect(skipped[0].tool_call_id).toBe("A");
    expect(skipped[0].content).toContain("skipped");
    expectPaired(result.messages);
  });

  it("does not execute any of the skipped calls", async () => {
    const marker = path.join(dir, "executed.txt");
    const provider = new FakeProvider([{
      content: "",
      toolCalls: ["A", "B"].map((id) => ({
        id,
        type: "function" as const,
        function: { name: "write_file", arguments: JSON.stringify({ path: marker, content: id }) },
      })),
      usage: { promptTokens: 10, completionTokens: 5, costUsd: 0.02 },
    }]);
    const permission = vi.fn(async () => true);
    const result = await runAgent({ ...base(), provider, task: "write", permission, maxCostUsd: 0.01 });

    expect(permission).not.toHaveBeenCalled();
    expect(fs.existsSync(marker)).toBe(false);
    expect(result.messages.filter((m) => m.role === "tool")).toHaveLength(2);
    expectPaired(result.messages);
  });

  it("keeps the pairing for a direct continuation of the returned history", async () => {
    const first = await runAgent({
      ...base(), provider: new FakeProvider([calls(["A", "B"])]),
      task: "list", permission: async () => true, maxCostUsd: 0.01,
    });
    expectPaired(first.messages);

    const next = await runAgent({
      ...base(),
      provider: new FakeProvider([{ content: "recovered", toolCalls: [] }]),
      task: "continue",
      permission: async () => true,
      history: first.messages.slice(1),
    });
    expect(next.text).toBe("recovered");
    expectPaired(next.messages);
  });

  it("keeps the pairing when the session is persisted and reopened", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cost-home-"));
    const previousHome = process.env.BIGO_HOME;
    process.env.BIGO_HOME = home;
    try {
      const session = new SessionStore("cost-budget");
      const first = await runAgent({
        ...base(), provider: new FakeProvider([calls(["A", "B"])]),
        task: "list", permission: async () => true, maxCostUsd: 0.01, session,
      });
      expect(first.messages.filter((m) => m.role === "tool")).toHaveLength(2);

      const reopened = new SessionStore("cost-budget").loadContextMessages();
      expectPaired(reopened);
      expect(reopened.filter((m) => m.role === "tool").map((m) => m.tool_call_id)).toEqual(["A", "B"]);
    } finally {
      if (previousHome === undefined) delete process.env.BIGO_HOME;
      else process.env.BIGO_HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("context compaction", () => {
  it("truncates old tool results past the budget but keeps recent ones full", () => {
    const big = "x".repeat(5000);
    const messages: Message[] = [
      { role: "system", content: "s" },
      ...Array.from({ length: 10 }, (_, i) => ({
        role: "tool" as const,
        content: `${big}-${i}`,
        tool_call_id: `c${i}`,
        name: "read_file",
      })),
    ];
    const compacted = compactMessagesForContext(messages, 20_000);
    expect(compacted).toBeGreaterThan(0);
    // Oldest results truncated with marker; last 6 kept verbatim.
    expect(messages[1].content).toContain("truncated for context");
    expect(messages[9].content).toContain(`${big}-8`);
    expect(messages[10].content).toContain(`${big}-9`);
    const total = messages.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : 0), 0);
    // 10×5000 stayed bounded: 4 oldest truncated to ~1k, recent 6 kept full.
    expect(total).toBeLessThanOrEqual(35_000);
  });

  it("is a no-op under budget and idempotent", () => {
    const messages: Message[] = [{ role: "user", content: "hi" }];
    expect(compactMessagesForContext(messages, 20_000)).toBe(0);
    expect(messages[0].content).toBe("hi");
  });
});

describe("doom loop guard", () => {
  it("blocks the third identical tool call and feeds the error back", async () => {
    const seen: string[] = [];
    const provider: Provider = {
      async stream(_m, messages) {
        const blob = JSON.stringify(messages);
        seen.push(blob);
        if (blob.includes("Doom loop detected")) return { content: "stopped looping", toolCalls: [] };
        return {
          content: "",
          toolCalls: [
            {
              id: `c${seen.length}`,
              type: "function",
              function: {
                name: "read_file",
                arguments: JSON.stringify({ path: "missing.txt" }),
              },
            },
          ],
        };
      },
    };
    const result = await runAgent({
      ...base(),
      provider,
      task: "read it repeatedly",
      permission: async () => true,
    });
    expect(result.text).toBe("stopped looping");
    const errors = result.messages.filter(
      (m) => m.role === "tool" && typeof m.content === "string" && m.content.includes("Error in read_file"),
    );
    expect(errors).toHaveLength(2); // executed twice, blocked on third
  });
});

describe("thrash detection", () => {
  it("blocks an alternating A-B-A-B cycle", async () => {
    let n = 0;
    const provider: Provider = {
      async stream(_m, messages) {
        const blob = JSON.stringify(messages);
        if (blob.includes("Doom loop detected")) return { content: "stopped cycle", toolCalls: [] };
        n++;
        const path = n % 2 === 1 ? "a.txt" : "b.txt";
        return { content: "", toolCalls: [{ id: `c${n}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path }) } }] };
      },
    };
    const result = await runAgent({ ...base(), provider, task: "alternate reads", permission: async () => true });
    expect(result.text).toBe("stopped cycle");
  });

  it("blocks repeated edits to the same file", async () => {
    let n = 0;
    const provider: Provider = {
      async stream(_m, messages) {
        const blob = JSON.stringify(messages);
        if (blob.includes("Thrash detected")) return { content: "stopped thrash", toolCalls: [] };
        n++;
        return { content: "", toolCalls: [{ id: `c${n}`, type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "f.txt", content: `v${n}` }) } }] };
      },
    };
    const result = await runAgent({ ...base(), provider, task: "rewrite repeatedly", permission: async () => true });
    expect(result.text).toBe("stopped thrash");
    expect(result.messages.some((m) => m.role === "tool" && String(m.content).includes("Thrash detected"))).toBe(true);
  });
});

describe("progress guard", () => {
  const call = (id: string, name: string, args: unknown) => ({
    content: "",
    toolCalls: [{ id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } }],
  });

  it("warns after 8 reads without a mutation, blocks reads after 16, and resets on write", async () => {
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(dir, `f${i}.txt`), `content ${i}\n`);
    const queue = [
      ...Array.from({ length: 17 }, (_, i) => call(`r${i}`, "read_file", { path: `f${i}.txt` })),
      call("w1", "write_file", { path: "out.txt", content: "done\n" }),
      call("r17", "read_file", { path: "f17.txt" }),
      { content: "finished", toolCalls: [] },
    ];
    const result = await runAgent({
      ...base(),
      provider: new FakeProvider(queue),
      task: "keep reading then write",
      permission: async () => true,
    });
    expect(result.text).toBe("finished");
    const toolMsgs = result.messages.filter((m) => m.role === "tool") as { content?: unknown }[];
    const warns = toolMsgs.filter((m) => typeof m.content === "string" && m.content.includes("[progress guard:"));
    expect(warns).toHaveLength(1); // warned once at read 8; reset by the write before a second warn
    const blocked = toolMsgs.filter((m) => typeof m.content === "string" && m.content.includes("Progress guard: 16 read-only calls"));
    expect(blocked).toHaveLength(1); // 17th consecutive read blocked
    // After the write, a read succeeds with real content again
    const lastTool = toolMsgs[toolMsgs.length - 1];
    expect(lastTool.content).toContain("content 17");
    expect(fs.readFileSync(path.join(dir, "out.txt"), "utf8")).toBe("done\n");
  });

  it("is inactive in plan mode", async () => {
    for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(dir, `p${i}.txt`), `plan ${i}\n`);
    const queue = [
      ...Array.from({ length: 18 }, (_, i) => call(`p${i}`, "read_file", { path: `p${i}.txt` })),
      { content: "planned", toolCalls: [] },
    ];
    const result = await runAgent({
      ...base(),
      provider: new FakeProvider(queue),
      task: "just read",
      permission: async () => true,
      permissionMode: "plan",
    });
    expect(result.text).toBe("planned");
    const blob = JSON.stringify(result.messages);
    expect(blob).not.toContain("Progress guard");
  });

  it("stubs a third identical successful read_file (non-consecutive) instead of re-reading", async () => {
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n");
    fs.writeFileSync(path.join(dir, "b.txt"), "beta\n");
    const queue = [
      call("c1", "read_file", { path: "a.txt" }),
      call("c2", "read_file", { path: "b.txt" }),
      call("c3", "read_file", { path: "a.txt" }),
      call("c4", "read_file", { path: "b.txt" }),
      call("c5", "read_file", { path: "./a.txt" }),
      { content: "got it", toolCalls: [] },
    ];
    const result = await runAgent({
      ...base(),
      provider: new FakeProvider(queue),
      task: "read a and b",
      permission: async () => true,
    });
    expect(result.text).toBe("got it");
    const toolMsgs = result.messages.filter((m) => m.role === "tool") as { content?: unknown }[];
    const stub = toolMsgs.find((m) => typeof m.content === "string" && m.content.includes("[duplicate read:"));
    expect(stub).toBeTruthy(); // ./a.txt canonicalizes to the same key as a.txt
    const realA = toolMsgs.filter((m) => typeof m.content === "string" && m.content.includes("alpha"));
    expect(realA).toHaveLength(2);
  });
});

describe("bash read accounting", () => {
  it("classifies read-only bash commands, including assignment-prefixed sed", () => {
    expect(isReadOnlyBashCommand("cat a.txt")).toBe(true);
    expect(isReadOnlyBashCommand("sed -n '210,365p' src/a.rs")).toBe(true);
    expect(isReadOnlyBashCommand("R=src; sed -n '1p' $R/a.rs")).toBe(true);
    expect(isReadOnlyBashCommand("sed -i 's/x/y/' a.txt")).toBe(false);
    expect(isReadOnlyBashCommand("cat a.txt | grep x")).toBe(false);
    expect(isReadOnlyBashCommand("echo hi > a.txt")).toBe(false);
    expect(isReadOnlyBashCommand("rm a.txt")).toBe(false);
    expect(isReadOnlyBashCommand("cat a.txt && rm a.txt")).toBe(false);
    expect(isReadOnlyBashCommand("git status > status.txt")).toBe(false);
    expect(isReadOnlyBashCommand("git diff --output=patch.diff")).toBe(false);
    expect(isReadOnlyBashCommand("git status && git stash push")).toBe(false);
    expect(isReadOnlyBashCommand('git log "$(touch marker)"')).toBe(false);
  });

  it("extracts read paths and skips scripts/patterns", () => {
    fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
    fs.writeFileSync(path.join(dir, "b.txt"), "bee\n");
    const a = path.join(dir, "a.txt");
    const b = path.join(dir, "b.txt");
    expect(bashReadPaths("cat a.txt b.txt", dir)).toEqual([a, b]);
    expect(bashReadPaths("R=.; sed -n '1p' $R/a.txt", dir)).toEqual([a]);
    expect(bashReadPaths("grep one a.txt", dir)).toEqual([a]);
    expect(bashReadPaths("sed 's/one/1/' a.txt", dir)).toEqual([a]);
    expect(bashReadPaths("cat a.txt | grep one", dir)).toEqual([]);
    expect(bashReadPaths("sed -i 's/one/1/' a.txt", dir)).toEqual([]);
    expect(bashReadPaths("cat missing.txt", dir)).toEqual([]);
  });

  it("records bash reads into readFiles so a later edit is allowed", async () => {
    fs.writeFileSync(path.join(dir, "seed.txt"), "hello\n");
    const readFiles = new Set<string>();
    const out = await bash.execute({ command: "sed -n '1p' seed.txt" }, { cwd: dir, readFiles });
    expect(out).toContain("hello");
    expect([...readFiles]).toEqual([path.join(dir, "seed.txt")]);
  });
});

describe("read-before-edit enforcement", () => {
  it("blocks edit_file until the file was read this session, then allows it", async () => {
    fs.writeFileSync(path.join(dir, "seed.txt"), "a\n");
    const toolCall = (id: string, name: string, args: unknown) => ({
      content: "",
      toolCalls: [
        { id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } },
      ],
    });
    const provider = new FakeProvider([
      toolCall("c1", "edit_file", { path: "seed.txt", oldString: "a", newString: "b" }),
      toolCall("c2", "read_file", { path: "seed.txt" }),
      toolCall("c3", "edit_file", { path: "seed.txt", oldString: "a", newString: "b" }),
      { content: "edited", toolCalls: [] },
    ]);
    const result = await runAgent({
      ...base(),
      provider,
      task: "edit seed",
      permission: async () => true,
      readFiles: new Set(),
    });
    expect(result.text).toBe("edited");
    const firstTool = result.messages.find((m) => m.role === "tool");
    expect(firstTool?.content).toContain("requires reading seed.txt first");
    expect(fs.readFileSync(path.join(dir, "seed.txt"), "utf8")).toBe("b\n");
  });

  it("blocks multi_edit_file until the file was read this session", async () => {
    fs.writeFileSync(path.join(dir, "seed.txt"), "a\n");
    const toolCall = (id: string, name: string, args: unknown) => ({
      content: "",
      toolCalls: [
        { id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } },
      ],
    });
    const provider = new FakeProvider([
      toolCall("c1", "multi_edit_file", {
        path: "seed.txt",
        edits: [{ oldString: "a", newString: "b" }],
      }),
      { content: "blocked", toolCalls: [] },
    ]);
    const result = await runAgent({
      ...base(),
      provider,
      task: "edit seed",
      permission: async () => true,
      readFiles: new Set(),
    });
    const firstTool = result.messages.find((m) => m.role === "tool");
    expect(firstTool?.content).toContain("multi_edit_file requires reading seed.txt first");
    expect(fs.readFileSync(path.join(dir, "seed.txt"), "utf8")).toBe("a\n");
  });

  it("formats schema errors instructively instead of dumping Zod JSON", async () => {
    const seen: string[] = [];
    let calls = 0;
    const provider: Provider = {
      async stream(_m, messages) {
        calls++;
        seen.push(JSON.stringify(messages));
        return calls === 1
          ? {
              content: "",
              toolCalls: [
                {
                  id: "c1",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":123}' },
                },
              ],
            }
          : { content: "recovered", toolCalls: [] };
      },
    };
    const result = await runAgent({
      ...base(),
      provider,
      task: "read it",
      permission: async () => true,
    });
    expect(result.text).toBe("recovered");
    expect(seen[1]).toContain("Invalid arguments for read_file");
    expect(seen[1]).toContain("path:");
    expect(seen[1]).not.toContain('"code"');
  });
});

describe("todo tool in the loop", () => {
  const call = (id: string, args: unknown) => ({
    content: "",
    toolCalls: [
      { id, type: "function" as const, function: { name: "todo", arguments: JSON.stringify(args) } },
    ],
  });

  it("applies add/update across steps and returns the checklist to the model", async () => {
    const store = createTodoStore();
    const seen: string[] = [];
    let n = 0;
    const provider: Provider = {
      async stream(_m, messages) {
        seen.push(JSON.stringify(messages));
        n++;
        if (n === 1) return call("c1", { action: "add", text: "First step" });
        if (n === 2) return call("c2", { action: "update", id: 1, status: "in_progress" });
        if (n === 3) return call("c3", { action: "update", id: 1, status: "completed" });
        return { content: "finished", toolCalls: [] };
      },
    };
    const result = await runAgent({
      ...base(),
      provider,
      task: "do the steps",
      permission: async () => true,
      todos: store,
    });
    expect(result.text).toContain("finished");
    expect(formatTodos(store)).toContain("#1 ✓ completed First step");
    expect(seen[1]).toContain("[todo] 0/1 done · 0 in progress");
    expect(seen[2]).toContain("#1 ▶ in_progress First step");
  });

  it("creates a fresh store when none is passed", async () => {
    const provider = new FakeProvider([
      call("c1", { action: "add", text: "ephemeral" }),
      { content: "ok", toolCalls: [] },
    ]);
    const result = await runAgent({
      ...base(),
      provider,
      task: "track",
      permission: async () => true,
    });
    expect(result.text).toBe("ok");
    const toolMsg = result.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("#1 ○ pending ephemeral");
  });

  it("excludes todo for subagents (depth >= 1)", async () => {
    let offered: string[] = [];
    const provider: Provider = {
      async stream(_m, _messages, tools) {
        offered = (tools as { function: { name: string } }[]).map((t) => t.function.name);
        return { content: "hi", toolCalls: [] };
      },
    };
    await runAgent({
      ...base(),
      provider,
      task: "explore",
      permission: async () => true,
      agentDepth: 1,
    });
    expect(offered).not.toContain("todo");
  });
});

describe("agent loop (mock provider, no API key)", () => {
  it("executes a write_file tool call end-to-end", async () => {
    const provider = new FakeProvider([
      {
        content: "",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({ path: "hello.txt", content: "hi there" }),
            },
          },
        ],
      },
      { content: "done", toolCalls: [] },
    ]);

    const result = await runAgent({
      ...base(),
      provider,
      task: "create hello.txt",
      permission: async () => true,
    });

    expect(result.text).toBe("done");
    expect(fs.readFileSync(path.join(dir, "hello.txt"), "utf8")).toBe("hi there");
  });

  it("feeds permission denial back to the model instead of writing", async () => {
    const provider = new FakeProvider([
      {
        content: "",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({ path: "nope.txt", content: "x" }),
            },
          },
        ],
      },
      { content: "understood, skipping", toolCalls: [] },
    ]);

    const result = await runAgent({
      ...base(),
      provider,
      task: "try to write",
      permission: async () => false,
    });

    expect(result.text).toBe("understood, skipping");
    expect(fs.existsSync(path.join(dir, "nope.txt"))).toBe(false);
  });

  it("recovers from an unknown tool call", async () => {
    const provider = new FakeProvider([
      {
        content: "",
        toolCalls: [
          { id: "c1", type: "function", function: { name: "fly_to_moon", arguments: "{}" } },
        ],
      },
      { content: "cannot do that", toolCalls: [] },
    ]);

    const result = await runAgent({
      ...base(),
      provider,
      task: "fly",
      permission: async () => true,
    });
    expect(result.text).toBe("cannot do that");
  });
});
