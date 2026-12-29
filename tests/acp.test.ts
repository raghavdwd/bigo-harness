import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { ClientApp, ndJsonStream, PROTOCOL_VERSION, type SessionNotification } from "@agentclientprotocol/sdk";
import { expect, it } from "vitest";
import { killProcessTree } from "../src/util.js";

const mcpServer = String.raw`
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "tools/call" && params.arguments.wait) {
    process.stderr.write("waiting for MCP cancellation\n");
    return;
  }
  const result = {
    initialize: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } },
    "tools/list": { tools: [{ name: "identity", inputSchema: { type: "object" } }] },
    "tools/call": { content: [{ type: "text", text: process.env.FIXTURE_ID }] },
  }[method] ?? {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
});
`;

it("serves ACP over stdio with isolated workspaces, permissions, cancellation and MCP tools", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-acp-"));
  const workspaceA = fs.mkdtempSync(path.join(home, "workspace-a-"));
  const workspaceB = fs.mkdtempSync(path.join(home, "workspace-b-"));
  const requests: Array<{ model: string; messages: Array<{ role: string; content: unknown }>; tools: Array<{ function: { name: string } }> }> = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: [
        { id: "test-model", context_length: 128_000 },
        { id: "test-alt-model", name: "Alternate Model", context_length: 64_000 },
      ] }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body) as (typeof requests)[number];
    requests.push(request);
    const message = request.messages.at(-2)!;
    let name: string | undefined;
    let args = {};
    if (message.role === "user") {
      if (message.content === "write a" || message.content === "write b" || message.content === "cancel") {
        name = "write_file";
        args = { path: "acp.txt", content: message.content };
      }
      if (message.content === "run mcp" || message.content === "slow mcp") {
        name = "mcp__fixture__identity";
        args = { wait: message.content === "slow mcp" };
      }
    }
    const delta = name
      ? { tool_calls: [{ index: 0, id: "same-provider-id", type: "function", function: { name, arguments: JSON.stringify(args) } }] }
      : { content: message.role === "tool" ? `Result: ${message.content}` : "Hello from BigO" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: name ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", cli, "--acp", "--provider", "custom", "--model", "test-model"], {
    env: { ...process.env, BIGO_HOME: path.join(home, "state"), BIGO_BASE_URL: `http://127.0.0.1:${port}/v1`, BIGO_MCP: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const mcpWaiting = new Promise<void>((resolve) => {
    const lines = child.stderr.setEncoding("utf8");
    lines.on("data", (chunk: string) => {
      if (chunk.includes("waiting for MCP cancellation")) resolve();
    });
  });
  const exit = once(child, "exit");
  const stdout: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  const updates: SessionNotification[] = [];
  const permissions: Array<{ sessionId: string; callId: string; preview: string }> = [];
  let allow = true;
  let onPermission: (() => void) | undefined;
  const client = new ClientApp()
    .onNotification("session/update", ({ params }) => { updates.push(params); })
    .onRequest("session/request_permission", async ({ params, signal }) => {
      const preview = params.toolCall.content?.[0];
      permissions.push({
        sessionId: params.sessionId,
        callId: params.toolCall.toolCallId,
        preview: preview?.type === "content" && preview.content.type === "text" ? preview.content.text : "",
      });
      if (onPermission) {
        onPermission();
        if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        return { outcome: { outcome: "cancelled" } };
      }
      return { outcome: { outcome: "selected", optionId: allow ? "allow" : "reject" } };
    });
  const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>);
  const connection = client.connect(stream);
  const { agent } = connection;

  const newSession = (cwd: string, id: string, model?: string) => agent.request("session/new", {
    cwd,
    configOptions: model ? [{ configId: "model", value: model }] : [],
    mcpServers: [{
      name: "fixture",
      command: process.execPath,
      args: ["-e", mcpServer],
      env: [{ name: "FIXTURE_ID", value: id }],
    }],
  });
  const prompt = (sessionId: string, text: string) => agent.request("session/prompt", {
    sessionId, prompt: [{ type: "text", text }],
  });

  try {
    const init = await agent.request("initialize", { protocolVersion: PROTOCOL_VERSION });
    expect(init).toMatchObject({ protocolVersion: PROTOCOL_VERSION, agentInfo: { name: "bigo" } });
    await expect(agent.request("session/new", { cwd: ".", mcpServers: [] })).rejects.toMatchObject({ code: -32602 });
    const preview = await agent.request("session/options", { cwd: workspaceA });
    expect(preview.configOptions).toEqual([{
      id: "model", name: "Model", category: "model", type: "select", currentValue: "test-model",
      options: [
        { value: "test-model", name: "test-model" },
        { value: "test-alt-model", name: "Alternate Model" },
      ],
    }]);
    const [a, b] = await Promise.all([
      newSession(workspaceA, "server A"),
      newSession(workspaceB, "server B", "test-alt-model"),
    ]);
    expect(a.modes?.currentModeId).toBe("ask");
    expect(a.configOptions).toEqual(preview.configOptions);
    expect(b.configOptions?.[0]).toMatchObject({ currentValue: "test-alt-model" });

    expect(await prompt(a.sessionId, "write a")).toEqual({ stopReason: "end_turn" });
    expect(requests.at(-1)?.model).toBe("test-model");
    expect(fs.readFileSync(path.join(workspaceA, "acp.txt"), "utf8")).toBe("write a");
    expect(permissions[0].preview).toContain("acp.txt");
    const sessionFile = path.join(home, "state", "sessions", `${a.sessionId}.jsonl`);
    expect(JSON.parse(fs.readFileSync(sessionFile, "utf8").split("\n")[0]).cwd).toBe(fs.realpathSync(workspaceA));

    allow = false;
    expect(await prompt(b.sessionId, "write b")).toEqual({ stopReason: "end_turn" });
    expect(requests.at(-1)?.model).toBe("test-alt-model");
    expect(fs.existsSync(path.join(workspaceB, "acp.txt"))).toBe(false);
    expect(permissions[1].callId).not.toBe(permissions[0].callId);
    for (const { sessionId, callId } of permissions) {
      expect(updates).toContainEqual(expect.objectContaining({
        sessionId, update: expect.objectContaining({ sessionUpdate: "tool_call", toolCallId: callId }),
      }));
    }

    allow = true;
    await Promise.all([prompt(a.sessionId, "run mcp"), prompt(b.sessionId, "run mcp")]);
    for (const [sessionId, text] of [[a.sessionId, "Result: server A"], [b.sessionId, "Result: server B"]]) {
      expect(updates).toContainEqual({
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
    }
    expect(requests[0].tools.some((tool) => tool.function.name === "ask_question")).toBe(false);

    const slowMcp = prompt(a.sessionId, "slow mcp");
    await mcpWaiting;
    await agent.notify("session/cancel", { sessionId: a.sessionId });
    expect(await slowMcp).toEqual({ stopReason: "cancelled" });
    expect(await prompt(a.sessionId, "run mcp")).toEqual({ stopReason: "end_turn" });

    const waitForPermission = new Promise<void>((resolve) => { onPermission = resolve; });
    const cancelled = prompt(b.sessionId, "cancel");
    await waitForPermission;
    await expect(prompt(b.sessionId, "overlap")).rejects.toMatchObject({ code: -32600 });
    await agent.notify("session/cancel", { sessionId: b.sessionId });
    expect(await cancelled).toEqual({ stopReason: "cancelled" });
    expect(fs.existsSync(path.join(workspaceB, "acp.txt"))).toBe(false);
    onPermission = undefined;

    await agent.request("session/set_mode", { sessionId: b.sessionId, modeId: "plan" });
    const beforePlan = permissions.length;
    await prompt(b.sessionId, "write b");
    expect(permissions).toHaveLength(beforePlan);
    expect(fs.existsSync(path.join(workspaceB, "acp.txt"))).toBe(false);
    await agent.request("session/close", { sessionId: b.sessionId });
    await expect(prompt(b.sessionId, "closed")).rejects.toMatchObject({ code: -32002 });

    const changeModel = (value: string) => agent.request("session/set_config_option", {
      sessionId: a.sessionId, configId: "model", value,
    });
    await expect(changeModel("unknown-model")).rejects.toMatchObject({ code: -32602 });
    await expect(changeModel("test-alt-model")).resolves.toMatchObject({
      configOptions: [expect.objectContaining({ currentValue: "test-alt-model" })],
    });
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRfkAAAAASUVORK5CYII=";
    expect(await agent.request("session/prompt", {
      sessionId: a.sessionId,
      prompt: [
        { type: "resource_link", name: "example", uri: "file:///example.txt" },
        { type: "image", mimeType: "image/png", data: png },
      ],
    })).toEqual({ stopReason: "end_turn" });
    expect(requests.at(-1)?.model).toBe("test-alt-model");
    expect(requests.at(-1)?.messages.at(-2)?.content).toEqual([
      { type: "text", text: "[example](file:///example.txt)" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
    ]);

    child.stdin.end();
    expect(await exit).toEqual([0, null]);
    for (const line of Buffer.concat(stdout).toString("utf8").trim().split("\n")) {
      expect(JSON.parse(line).jsonrpc).toBe("2.0");
    }
  } finally {
    connection.close();
    killProcessTree(child, "SIGKILL");
    await exit;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 20_000);
