import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgent } from "../src/agent/loop.js";
import { OpenRouterProvider } from "../src/agent/provider.js";
import type { Provider, ProviderResponse } from "../src/agent/types.js";
import { createUnifiedDiff } from "../src/tools/diff.js";
import { editFile, relativizeRgLine } from "../src/tools/files.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-v2-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

class FakeProvider implements Provider {
  constructor(private queue: ProviderResponse[]) {}
  async stream(_m: string, _msgs: never, _t: never, onText: (d: string) => void) {
    const next = this.queue.shift();
    if (!next) throw new Error("queue exhausted");
    if (next.content) onText(next.content);
    return next;
  }
}

const writeCall: ProviderResponse = {
  content: "",
  toolCalls: [
    {
      id: "c1",
      type: "function",
      function: {
        name: "write_file",
        arguments: JSON.stringify({ path: "x.txt", content: "hi" }),
      },
    },
  ],
};

describe("unified diff", () => {
  it("shows removals/additions with headers and context", () => {
    const d = createUnifiedDiff("a\nb\nc\nd\ne\nf\ng\n", "a\nB\nc\nd\ne\nf\ng\n", "f.txt");
    expect(d).toContain("--- a/f.txt");
    expect(d).toContain("+++ b/f.txt");
    expect(d).toContain("-b");
    expect(d).toContain("+B");
    expect(d).toContain("@@ -");
    expect(createUnifiedDiff("same", "same", "f")).toBe("");
  });

  it("edit_file preview is a diff of the change", () => {
    fs.writeFileSync(path.join(dir, "m.js"), "return a - b;\n");
    const preview = editFile.preview!(
      { path: "m.js", oldString: "a - b", newString: "a + b" } as never,
      { cwd: dir },
    );
    expect(preview).toContain("-return a - b;");
    expect(preview).toContain("+return a + b;");
  });
});

describe("cost budget", () => {
  it("stops before executing tools when reported cost exceeds budget", async () => {
    const provider = new FakeProvider([
      { ...writeCall, usage: { promptTokens: 100, completionTokens: 50, costUsd: 0.02 } },
      { content: "should not reach", toolCalls: [] },
    ]);
    const result = await runAgent({
      provider,
      model: "fake",
      cwd: dir,
      task: "write x",
      systemPrompt: "s",
      maxCostUsd: 0.01,
      permission: async () => true,
    });
    expect(result.text).toContain("cost budget");
    expect(result.costUsd).toBeCloseTo(0.02);
    expect(fs.existsSync(path.join(dir, "x.txt"))).toBe(false);
  });

  it("estimates cost from pricing when the API reports none", async () => {
    const provider = new FakeProvider([
      { ...writeCall, usage: { promptTokens: 10, completionTokens: 10 } },
    ]);
    const result = await runAgent({
      provider,
      model: "fake",
      cwd: dir,
      task: "write x",
      systemPrompt: "s",
      maxCostUsd: 0.01,
      pricing: { promptPerToken: 0.001, completionPerToken: 0.001 },
      permission: async () => true,
    });
    expect(result.costUsd).toBeCloseTo(0.02);
    expect(fs.existsSync(path.join(dir, "x.txt"))).toBe(false);
  });
});

const sse = (text: string) =>
  new Response(`data: {"choices":[{"delta":{"content":"${text}"}}]}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });

describe("provider resilience", () => {
  it("retries retryable failures then succeeds", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return calls < 3 ? new Response("boom", { status: 500 }) : sse("ok");
    }) as unknown as typeof fetch;
    const provider = new OpenRouterProvider("k", { fetchFn, maxRetries: 2, sleepFn: async () => {}, retryBaseMs: 1 });
    const res = await provider.stream("m", [], [], () => {});
    expect(res.content).toBe("ok");
    expect(calls).toBe(3);
  });

  it("does not retry non-retryable errors", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Response("unauthorized", { status: 401 });
    }) as unknown as typeof fetch;
    const provider = new OpenRouterProvider("k", { fetchFn, maxRetries: 3, sleepFn: async () => {} });
    await expect(provider.stream("m", [], [], () => {})).rejects.toThrow(/401/);
    expect(calls).toBe(1);
  });

  it("falls back to the fallback model after the primary fails", async () => {
    const seen: string[] = [];
    const fetchFn = (async (_url: string, init: { body: string }) => {
      const model = JSON.parse(init.body).model as string;
      seen.push(model);
      return model === "primary" ? new Response("down", { status: 503 }) : sse("from-fallback");
    }) as unknown as typeof fetch;
    const provider = new OpenRouterProvider("k", {
      fetchFn,
      maxRetries: 0,
      fallbackModel: "fallback/free",
      sleepFn: async () => {},
    });
    const res = await provider.stream("primary", [], [], () => {});
    expect(res.content).toBe("from-fallback");
    expect(seen).toEqual(["primary", "fallback/free"]);
  });

  it("fetches and caches pricing", async () => {
    let calls = 0;
    const fetchFn = (async () =>
      (calls++, Response.json({ data: [{ id: "m1", pricing: { prompt: "0.000001", completion: "0.000002" } }] }))) as unknown as typeof fetch;
    const provider = new OpenRouterProvider("k", { fetchFn });
    expect(await provider.getPricing("m1")).toEqual({ promptPerToken: 1e-6, completionPerToken: 2e-6 });
    await provider.getPricing("m1");
    expect(calls).toBe(1);
  });

  it("retries listModels after a failed fetch instead of caching the rejection", async () => {
    let calls = 0;
    const fetchFn = (async () =>
      (calls++, calls === 1
        ? new Response("down", { status: 503 })
        : Response.json({ data: [{ id: "m1" }] }))) as unknown as typeof fetch;
    const provider = new OpenRouterProvider("k", { fetchFn });
    await expect(provider.listModels!()).rejects.toThrow("models request failed (503)");
    await expect(provider.listModels!()).resolves.toEqual([{ id: "m1" }]);
    expect(calls).toBe(2);
    await provider.listModels!();
    expect(calls).toBe(2);
  });

  it("does not cache pricing as undefined after a failed models fetch", async () => {
    let calls = 0;
    const fetchFn = (async () =>
      (calls++, calls === 1
        ? new Response("down", { status: 503 })
        : Response.json({ data: [{ id: "m1", pricing: { prompt: "0.000001", completion: "0.000002" } }] }))) as unknown as typeof fetch;
    const provider = new OpenRouterProvider("k", { fetchFn });
    expect(await provider.getPricing("m1")).toBeUndefined();
    expect(await provider.getPricing("m1")).toEqual({ promptPerToken: 1e-6, completionPerToken: 2e-6 });
    expect(calls).toBe(2);
  });

  it("passes a timeout signal to the models fetch and retries after it fires", async () => {
    let calls = 0;
    let sawSignal = false;
    const fetchFn = (async (_url: string, init: { signal?: AbortSignal }) => {
      calls++;
      sawSignal = init.signal instanceof AbortSignal;
      if (calls === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return Response.json({ data: [{ id: "m1" }] });
    }) as unknown as typeof fetch;
    const provider = new OpenRouterProvider("k", { fetchFn, timeoutMs: 10 });
    await expect(provider.listModels!()).rejects.toThrow("models request timed out");
    expect(sawSignal).toBe(true);
    await expect(provider.listModels!()).resolves.toEqual([{ id: "m1" }]);
    expect(calls).toBe(2);
  });
});

describe("ripgrep output", () => {
  it("relativizes absolute paths preserving content colons", () => {
    expect(relativizeRgLine("/tmp/x/a.ts:3:hello:world", "/tmp/x")).toBe("a.ts:3:hello:world");
    expect(relativizeRgLine("relative:1:x", "/tmp/x")).toBe("relative:1:x");
  });
});
