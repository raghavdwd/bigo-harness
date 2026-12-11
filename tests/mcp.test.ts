import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  approveMcpServer,
  isMcpServerApproved,
  loadMcpServers,
} from "../src/mcp/config.js";
import { McpManager } from "../src/mcp/manager.js";
import { getDynamicTools, getToolDefinitions, setDynamicTools } from "../src/tools/registry.js";

const fixture = path.join(process.cwd(), "tests/fixtures/mcp-echo-server.mjs");

let home: string;
let cwd: string;
let env: NodeJS.ProcessEnv;
let managers: McpManager[] = [];

function writeGlobalConfig(servers: Record<string, unknown>): void {
  const dir = path.join(home, ".bigo");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "mcp.json"), JSON.stringify({ mcpServers: servers }));
}

function writeProjectConfig(servers: Record<string, unknown>): void {
  const dir = path.join(cwd, ".bigo");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "mcp.json"), JSON.stringify({ mcpServers: servers }));
}

function echoServer(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { command: process.execPath, args: [fixture], ...extra };
}

function makeManager(): McpManager {
  const m = new McpManager({ cwd, env });
  managers.push(m);
  return m;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-mcp-home-"));
  cwd = path.join(home, "proj");
  fs.mkdirSync(cwd, { recursive: true });
  env = { ...process.env, HOME: home, BIGO_HOME: path.join(home, ".bigo") };
  managers = [];
});
afterEach(async () => {
  for (const m of managers) await m.shutdown().catch(() => undefined);
  setDynamicTools([]);
  fs.rmSync(home, { recursive: true, force: true });
});

describe("MCP config", () => {
  it("merges global + project (project wins), expands env, gates project trust", () => {
    writeGlobalConfig({
      shared: { command: "global-cmd" },
      onlyGlobal: echoServer(),
    });
    writeProjectConfig({
      shared: { command: "project-cmd", args: ["${MY_FLAG:-fallback}"] },
    });
    env.MY_FLAG = "from-env";
    const { servers, errors } = loadMcpServers(cwd, env);
    expect(errors).toEqual([]);
    const byName = new Map(servers.map((s) => [s.name, s]));
    expect(byName.get("shared")?.command).toBe("project-cmd");
    expect(byName.get("shared")?.args).toEqual(["from-env"]);
    expect(byName.get("onlyGlobal")?.source).toBe("global");

    const projectServer = byName.get("shared")!;
    expect(isMcpServerApproved(projectServer, cwd, env)).toBe(false);
    expect(isMcpServerApproved(byName.get("onlyGlobal")!, cwd, env)).toBe(true);
    approveMcpServer(projectServer, cwd, env);
    expect(isMcpServerApproved(projectServer, cwd, env)).toBe(true);
    // Changed command invalidates the approval fingerprint.
    expect(isMcpServerApproved({ ...projectServer, command: "other" }, cwd, env)).toBe(false);
  });
});

describe("MCP stdio lifecycle", () => {
  it("connects, registers tools, calls them, and refreshes on list_changed", async () => {
    writeGlobalConfig({ echo: echoServer() });
    const manager = makeManager();
    await manager.start();
    expect(manager.getServer("echo")?.status).toBe("connected");

    const names = getDynamicTools().map((t) => t.name);
    expect(names).toContain("mcp__echo__echo");
    expect(names).toContain("mcp__echo__list_resources");
    expect(names).toContain("mcp__echo__read_resource");

    const echo = getDynamicTools().find((t) => t.name === "mcp__echo__echo")!;
    expect(echo.requiresPermission).toBe(true);
    await expect(echo.execute({ hello: 1 }, { cwd })).resolves.toContain('"hello":1');

    const fail = getDynamicTools().find((t) => t.name === "mcp__echo__fail")!;
    await expect(fail.execute({}, { cwd })).rejects.toThrow(/boom/);

    // Resources + prompts surface.
    expect(await manager.readResource("echo", "echo://hello")).toBe("resource-body");
    const commands = manager.promptCommands();
    expect(commands.map((c) => c.command)).toEqual(["mcp__echo__greet"]);
    expect(await manager.getPromptText("echo", "greet", { who: "Ada" })).toContain("Hello Ada");

    // list_changed refresh.
    const adder = getDynamicTools().find((t) => t.name === "mcp__echo__add_tool")!;
    await adder.execute({}, { cwd });
    await new Promise((r) => setTimeout(r, 300));
    expect(getDynamicTools().map((t) => t.name)).toContain("mcp__echo__extra");

    // Subagent-style filtering excludes MCP tools.
    const filtered = getToolDefinitions({ allowedTools: new Set(["read_file"]) }).map((t) => t.function.name);
    expect(filtered).not.toContain("mcp__echo__echo");
  });

  it("times out slow calls per server config", async () => {
    writeGlobalConfig({ echo: echoServer({ timeoutMs: 200 }) });
    const manager = makeManager();
    await manager.start();
    await expect(manager.callTool("echo", "slow", {})).rejects.toThrow(/timed out/);
  });

  it("holds unapproved project servers until /mcp approve", async () => {
    writeProjectConfig({ echo: echoServer() });
    const manager = makeManager();
    await manager.start();
    expect(manager.getServer("echo")?.status).toBe("needs-approval");
    expect(getDynamicTools()).toEqual([]);
    await manager.approve("echo");
    expect(manager.getServer("echo")?.status).toBe("connected");
    expect(getDynamicTools().map((t) => t.name)).toContain("mcp__echo__echo");
  });

  it("reports a broken server without failing startup", async () => {
    writeGlobalConfig({ broken: { command: "/nonexistent/mcp-binary-xyz", args: [] } });
    const manager = makeManager();
    await manager.start();
    const state = manager.getServer("broken")!;
    expect(state.status).toBe("error");
    expect(state.error).toBeTruthy();
  });
});

describe("MCP HTTP + OAuth", () => {
  it("discovers the token endpoint via 401 resource_metadata and calls with a bearer token", async () => {
    const requests: string[] = [];
    const server = http.createServer(async (req, res) => {
      const port = (server.address() as { port: number }).port;
      const base = `http://127.0.0.1:${port}`;
      if (req.url === "/token") {
        const body = await new Promise<string>((resolve) => {
          let data = "";
          req.on("data", (c) => (data += c));
          req.on("end", () => resolve(data));
        });
        expect(body).toContain("grant_type=client_credentials");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "good-token", expires_in: 3600 }));
        return;
      }
      if (req.url === "/meta") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ authorization_servers: [base] }));
        return;
      }
      if (req.url === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ token_endpoint: `${base}/token` }));
        return;
      }
      if (req.url === "/mcp" && req.method === "POST") {
        if (req.headers.authorization !== "Bearer good-token") {
          res.writeHead(401, {
            "WWW-Authenticate": `Bearer resource_metadata="${base}/meta", error="invalid_token"`,
          });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        requests.push("authed");
        let data = "";
        req.on("data", (c) => (data += c));
        req.on("end", () => {
          const msg = JSON.parse(data || "{}");
          const result =
            msg.method === "initialize"
              ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "http-fixture" } }
              : msg.method === "tools/list"
                ? { tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] }
                : msg.method === "tools/call"
                  ? { content: [{ type: "text", text: JSON.stringify(msg.params?.arguments ?? {}) }] }
                  : { resources: [] };
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Mcp-Session-Id": "sess-1",
          });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      writeGlobalConfig({
        web: {
          url: `http://127.0.0.1:${port}/mcp`,
          oauth: { clientId: "cid", clientSecret: "sec" },
        },
      });
      const manager = makeManager();
      await manager.start();
      expect(manager.getServer("web")?.status).toBe("connected");
      expect(await manager.callTool("web", "echo", { via: "http" })).toContain('"via":"http"');
      expect(requests.length).toBeGreaterThan(0);
    } finally {
      server.close();
    }
  });
});
