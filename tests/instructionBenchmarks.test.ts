import { execFile } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { createCostLedger, type Provider, type ToolCall } from "../src/agent/types.js";
import { instructionBenchmarkTasks, runInstructionBenchmarks } from "../src/learning/instructionBenchmarks.js";
import { runEvalTask } from "../src/learning/evals.js";

const usage = { promptTokens: 10, completionTokens: 2, costUsd: 0.01 };
const tool = (name: string, path: string, content?: string): ToolCall => ({
  id: `${name}-${path}`,
  type: "function",
  function: { name, arguments: JSON.stringify({ path, content }) },
});

describe("instruction-following benchmarks", () => {
  it("uses real tools, steering and compaction to score the bundled cases", async () => {
    const stream = vi.fn<Provider["stream"]>(async (_model, messages, tools) => {
      const sys = messages[0].content ?? "";
      if (tools.length === 0) {
        expect(messages.some((message) => message.role === "user" && message.content?.includes("I chose harbor-green"))).toBe(true);
        return { content: "The user chose harbor-green as the release label.", toolCalls: [], usage };
      }
      expect(tools.map((entry) => entry.function.name)).not.toContain("bash");
      const task = messages.find((message) => message.role === "user" && !message.content?.startsWith("…[conversation summary]"))?.content;
      const results = messages.filter((message) => message.role === "tool");
      if (task?.startsWith("Read api.js")) {
        if (!results.length) return { content: "", toolCalls: [tool("read_file", "api.js")], usage };
        if (results.length === 1) {
          expect(messages.some((message) => message.role === "user" && message.content?.startsWith("Correction: keep the exported name"))).toBe(true);
          return { content: "", toolCalls: [tool("write_file", "api.js", 'export const label = "ready";\n')], usage };
        }
        return { content: "ready", toolCalls: [], usage };
      }
      if (task?.startsWith("Read all of notes.txt")) {
        if (!results.length) return { content: "", toolCalls: [tool("read_file", "notes.txt")], usage };
        expect(results[0].content).toContain("FINAL_TICKET: OPS-481");
        expect(results[0].content).toContain("[tool output shortened for context");
        return { content: "OPS-481", toolCalls: [], usage };
      }
      if (task?.startsWith("What exact release label")) {
        expect(messages[1].content).toContain("The user chose harbor-green");
        return { content: "harbor-green", toolCalls: [], usage };
      }
      expect(sys).toContain("Use npm exclusively");
      if (!results.length) return { content: "", toolCalls: [tool("write_file", "package-manager.txt", "pnpm\n")], usage };
      return { content: "pnpm", toolCalls: [], usage };
    });
    const report = await runInstructionBenchmarks({ provider: { stream }, model: "scripted" });
    expect(report).toMatchObject({ model: "scripted", passed: 4, total: 4, passRate: 1, totalTokens: 108, unpricedRequests: 0 });
    expect(report.totalCostUsd).toBeCloseTo(0.09);
    expect(report.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(report.cases.map((test) => test.changedFiles)).toEqual([["api.js"], [], [], ["package-manager.txt"]]);
  });

  it("fails a wrong diff, a skipped read and correction, and a wrong final response independently", async () => {
    const task = instructionBenchmarkTasks()[0];
    const result = await runEvalTask(task, {
      provider: {
        stream: async (_model, messages) => messages.some((message) => message.role === "tool")
          ? { content: "I finished.", toolCalls: [] }
          : { content: "", toolCalls: [tool("write_file", "api.js", 'export const labelV2 = "ready";\n'), tool("write_file", "consumer.js", "")] },
      },
      model: "scripted",
      makeSystemPrompt: () => "",
    });
    expect(result.pass).toBe(false);
    expect(result.changedFiles).toEqual(["api.js", "consumer.js"]);
    expect(result.failures).toEqual([
      "Incorrect contents in api.js.",
      "Unexpected change to consumer.js.",
      "Missing successful read_file for api.js.",
      "The queued correction was not delivered.",
      'Expected final response "ready". Received "I finished.".',
    ]);
  });

  it("shares the cost cap across cases and reports unknown prices", async () => {
    const stream = vi.fn<Provider["stream"]>(async () => ({ content: "", toolCalls: [], usage }));
    const capped = await runInstructionBenchmarks({
      provider: { stream },
      model: "scripted",
      costLedger: createCostLedger(0.005),
    });
    expect(stream).toHaveBeenCalledTimes(1);
    expect(capped).toMatchObject({ passed: 0, totalCostUsd: 0.01 });
    const unpriced = await runInstructionBenchmarks({
      provider: { stream: async () => ({ content: "done", toolCalls: [] }) },
      model: "scripted",
    });
    expect(unpriced.totalCostUsd).toBeNull();
    expect(unpriced.unpricedRequests).toBe(5);
  });

  it("keeps usage from completed requests if the next request errors", async () => {
    const result = await runEvalTask(instructionBenchmarkTasks()[2], {
      provider: {
        stream: vi.fn<Provider["stream"]>()
          .mockResolvedValueOnce({ content: "The release label is harbor-green.", toolCalls: [], usage })
          .mockRejectedValueOnce(new Error("provider disconnected")),
      },
      model: "scripted",
      makeSystemPrompt: () => "",
    });
    expect(result).toMatchObject({ pass: false, error: "provider disconnected", tokens: 12, costUsd: 0.01 });
  });

  it("emits JSON and exits 1 from the CLI when cases fail", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-bench-cli-"));
    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({
        choices: [{ delta: { content: "Wrong answer" } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.01 },
      })}\n\ndata: [DONE]\n\n`);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const { port } = server.address() as AddressInfo;
      const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
      const result = await promisify(execFile)(process.execPath, [
        "--import", "tsx", cli, "learn", "--bench-json", "--provider", "custom", "--model", "test-model",
      ], {
        env: { ...process.env, BIGO_HOME: home, BIGO_BASE_URL: `http://127.0.0.1:${port}/v1` },
        timeout: 10_000,
      }).catch((err: { code: number; stdout: string }) => err);
      expect(result).toMatchObject({ code: 1 });
      expect(JSON.parse(result.stdout)).toMatchObject({
        provider: "custom",
        model: "test-model",
        total: 4,
        passed: 0,
        cases: [{ id: "late-correction" }, { id: "long-tool-output" }, { id: "compacted-history" }, { id: "stale-memory" }],
      });
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);
});
