import { z } from "zod";
import type { ToolSpec } from "../tools/registry.js";
import { setDynamicTools } from "../tools/registry.js";
import { HttpTransport, StdioTransport, type McpTransport } from "./client.js";
import {
  approveMcpServer,
  isMcpServerApproved,
  loadMcpServers,
  type McpServerConfig,
} from "./config.js";
import { McpTokenProvider } from "./oauth.js";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_TIMEOUT_MS = 30_000;

export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpResourceInfo {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptArg {
  name: string;
  description?: string;
  required?: boolean;
}

export interface McpPromptInfo {
  name: string;
  title?: string;
  description?: string;
  arguments?: McpPromptArg[];
}

export type McpServerStatus = "connecting" | "connected" | "down" | "needs-approval" | "disabled" | "error";

export interface McpServerState {
  config: McpServerConfig;
  status: McpServerStatus;
  error?: string;
  tools: McpToolInfo[];
  resources: McpResourceInfo[];
  prompts: McpPromptInfo[];
}

export interface McpPromptCommand {
  command: string;
  server: string;
  prompt: McpPromptInfo;
}

function sanitize(part: string): string {
  return part.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "x";
}

export function mcpToolName(server: string, tool: string): string {
  return `mcp__${sanitize(server)}__${sanitize(tool)}`;
}

function normalizeSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  if (schema && typeof schema === "object" && !Array.isArray(schema)) {
    if (schema.type === "object" || schema.properties) {
      return { type: "object", ...schema };
    }
  }
  return { type: "object", properties: {}, additionalProperties: true };
}

interface ServerEntry extends McpServerState {
  transport?: McpTransport;
}

export class McpManager {
  private servers = new Map<string, ServerEntry>();
  private loadErrors: string[] = [];
  private exitHook?: () => void;

  constructor(private opts: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof fetch;
    onLog?: (line: string) => void;
    clientServers?: readonly McpServerConfig[];
    onTools?: (tools: ToolSpec[]) => void;
  }) {}

  private log(line: string): void {
    this.opts.onLog?.(line);
  }

  async start(): Promise<void> {
    const { servers, errors } = loadMcpServers(this.opts.cwd, this.opts.env);
    this.loadErrors = errors;
    for (const e of errors) this.log(`[mcp] config error: ${e}`);
    const configs = new Map(servers.map((server) => [server.name, server]));
    for (const server of this.opts.clientServers ?? []) configs.set(server.name, server);
    for (const config of configs.values()) {
      const entry: ServerEntry = { config, status: "down", tools: [], resources: [], prompts: [] };
      if (config.disabled) {
        entry.status = "disabled";
      } else if (!isMcpServerApproved(config, this.opts.cwd, this.opts.env)) {
        entry.status = "needs-approval";
        entry.error = `Project server "${config.name}" is not approved. Run /mcp approve ${config.name} to start it.`;
      }
      this.servers.set(config.name, entry);
    }
    if (!this.exitHook && !this.opts.onTools) {
      this.exitHook = () => {
        for (const e of this.servers.values()) {
          if (e.transport instanceof StdioTransport) e.transport.terminateSync();
        }
      };
      process.once("exit", this.exitHook);
    }
    await Promise.all(
      [...this.servers.values()]
        .filter((e) => e.status !== "disabled" && e.status !== "needs-approval")
        .map((e) => this.connect(e.config.name).catch(() => undefined)),
    );
  }

  listServers(): McpServerState[] {
    return [...this.servers.values()].map(({ transport: _t, ...state }) => state);
  }

  getServer(name: string): McpServerState | undefined {
    const e = this.servers.get(name);
    if (!e) return undefined;
    const { transport: _t, ...state } = e;
    return state;
  }

  configErrors(): string[] {
    return [...this.loadErrors];
  }

  promptCommands(): McpPromptCommand[] {
    const out: McpPromptCommand[] = [];
    for (const e of this.servers.values()) {
      if (e.status !== "connected") continue;
      for (const prompt of e.prompts) {
        out.push({ command: mcpToolName(e.config.name, prompt.name), server: e.config.name, prompt });
      }
    }
    return out;
  }

  private timeoutFor(config: McpServerConfig): number {
    return config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private buildTransport(config: McpServerConfig): McpTransport {
    if (config.url) {
      const tokenProvider = config.oauth
        ? new McpTokenProvider(config.name, config.oauth, { env: this.opts.env, fetchFn: this.opts.fetchFn })
        : undefined;
      return new HttpTransport({ url: config.url, headers: config.headers, fetchFn: this.opts.fetchFn, tokenProvider });
    }
    if (!config.command) throw new Error(`MCP server "${config.name}" has neither command nor url`);
    return new StdioTransport(config.command, config.args ?? [], {
      cwd: this.opts.cwd,
      env: config.env,
      onStderr: (line) => this.log(`[mcp:${config.name}] ${line}`),
    });
  }

  async connect(name: string): Promise<void> {
    const entry = this.servers.get(name);
    if (!entry) throw new Error(`Unknown MCP server: ${name}`);
    if (!isMcpServerApproved(entry.config, this.opts.cwd, this.opts.env)) {
      entry.status = "needs-approval";
      entry.error = `Project server "${name}" is not approved. Run /mcp approve ${name} to start it.`;
      throw new Error(`MCP server "${name}" needs approval first: /mcp approve ${name}`);
    }
    entry.status = "connecting";
    entry.error = undefined;
    const transport = this.buildTransport(entry.config);
    entry.transport = transport;
    transport.onNotification = (method) => {
      if (method === "notifications/tools/list_changed") {
        void this.refreshTools(name).catch((err) => this.log(`[mcp:${name}] tools refresh failed: ${(err as Error).message}`));
      }
    };
    try {
      const timeout = this.timeoutFor(entry.config);
      await transport.request(
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "bigo-harness", version: "0.24.0" },
        },
        Math.min(timeout, 10_000),
      );
      if (entry.transport !== transport) return;
      transport.notify("notifications/initialized", {});
      const connected = { ...entry, transport };
      const tools = await this.fetchTools(connected);
      const resources = await this.fetchResources(connected).catch(() => []);
      const prompts = await this.fetchPrompts(connected).catch(() => []);
      if (entry.transport !== transport) return;
      Object.assign(entry, { tools, resources, prompts });
      entry.status = "connected";
      this.publishTools();
    } catch (err) {
      if (entry.transport !== transport) return;
      entry.status = "error";
      entry.error = (err as Error).message;
      entry.tools = [];
      entry.resources = [];
      entry.prompts = [];
      await transport.close().catch(() => undefined);
      if (entry.transport === transport) entry.transport = undefined;
      this.publishTools();
      throw err;
    }
  }

  async reconnect(name: string): Promise<void> {
    const entry = this.servers.get(name);
    if (!entry) throw new Error(`Unknown MCP server: ${name}`);
    await entry.transport?.close().catch(() => undefined);
    entry.transport = undefined;
    entry.status = "down";
    this.publishTools();
    await this.connect(name);
  }

  async approve(name: string): Promise<void> {
    const entry = this.servers.get(name);
    if (!entry) throw new Error(`Unknown MCP server: ${name}`);
    approveMcpServer(entry.config, this.opts.cwd, this.opts.env);
    entry.error = undefined;
    await this.connect(name);
  }

  async disconnect(name: string): Promise<void> {
    const entry = this.servers.get(name);
    if (!entry) return;
    const transport = entry.transport;
    entry.transport = undefined;
    entry.tools = [];
    entry.resources = [];
    entry.prompts = [];
    entry.status = "down";
    this.publishTools();
    await transport?.close().catch(() => undefined);
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.servers.keys()].map((n) => this.disconnect(n).catch(() => undefined)));
  }

  private async fetchTools(entry: ServerEntry): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    do {
      const res = (await entry.transport!.request(
        "tools/list",
        cursor ? { cursor } : {},
        this.timeoutFor(entry.config),
      )) as { tools?: McpToolInfo[]; nextCursor?: string };
      tools.push(...(res.tools ?? []));
      cursor = res.nextCursor;
    } while (cursor);
    return tools;
  }

  private async fetchResources(entry: ServerEntry): Promise<McpResourceInfo[]> {
    const res = (await entry.transport!.request("resources/list", {}, this.timeoutFor(entry.config))) as {
      resources?: McpResourceInfo[];
    };
    return res.resources ?? [];
  }

  private async fetchPrompts(entry: ServerEntry): Promise<McpPromptInfo[]> {
    const res = (await entry.transport!.request("prompts/list", {}, this.timeoutFor(entry.config))) as {
      prompts?: McpPromptInfo[];
    };
    return res.prompts ?? [];
  }

  private async refreshTools(name: string): Promise<void> {
    const entry = this.servers.get(name);
    if (!entry?.transport || entry.status !== "connected") return;
    entry.tools = await this.fetchTools(entry);
    this.publishTools();
  }

  async callTool(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const entry = this.servers.get(server);
    if (!entry?.transport) throw new Error(`MCP server "${server}" is not connected`);
    const result = (await entry.transport.request(
      "tools/call",
      { name: tool, arguments: args },
      this.timeoutFor(entry.config),
      signal,
    )) as {
      content?: Array<Record<string, unknown>>;
      structuredContent?: unknown;
      isError?: boolean;
    };
    const parts: string[] = [];
    for (const item of result.content ?? []) {
      if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
      else if (item.type === "image") parts.push(`[image content (${String(item.mimeType ?? "image")}) omitted]`);
      else if (item.type === "resource") {
        const resource = item.resource as { text?: string; blob?: string } | undefined;
        parts.push(resource?.text ?? (resource?.blob ? "[binary resource omitted]" : JSON.stringify(resource ?? item)));
      } else {
        parts.push(JSON.stringify(item));
      }
    }
    if (!parts.length && result.structuredContent !== undefined) {
      parts.push(JSON.stringify(result.structuredContent));
    }
    const text = parts.join("\n");
    if (result.isError) throw new Error(text || `MCP tool ${server}/${tool} failed`);
    return text;
  }

  async readResource(server: string, uri: string, signal?: AbortSignal): Promise<string> {
    const entry = this.servers.get(server);
    if (!entry?.transport) throw new Error(`MCP server "${server}" is not connected`);
    const result = (await entry.transport.request(
      "resources/read",
      { uri },
      this.timeoutFor(entry.config),
      signal,
    )) as { contents?: Array<{ text?: string; blob?: string; mimeType?: string }> };
    const parts = (result.contents ?? []).map((c) =>
      c.text !== undefined ? c.text : c.blob ? "[binary resource omitted]" : JSON.stringify(c),
    );
    return parts.join("\n");
  }

  async getPromptText(server: string, prompt: string, args: Record<string, string>): Promise<string> {
    const entry = this.servers.get(server);
    if (!entry?.transport) throw new Error(`MCP server "${server}" is not connected`);
    const result = (await entry.transport.request(
      "prompts/get",
      { name: prompt, arguments: args },
      this.timeoutFor(entry.config),
    )) as { messages?: Array<{ content?: { type?: string; text?: string } }> };
    const parts = (result.messages ?? []).map((m) =>
      m.content?.type === "text" && typeof m.content.text === "string" ? m.content.text : JSON.stringify(m.content ?? m),
    );
    return parts.join("\n\n");
  }

  private publishTools(): void {
    const specs: ToolSpec[] = [];
    const used = new Set<string>();
    const uniqueName = (base: string): string => {
      let name = base;
      let n = 2;
      while (used.has(name)) name = `${base}_${n++}`;
      used.add(name);
      return name;
    };
    for (const entry of this.servers.values()) {
      if (entry.status !== "connected") continue;
      const server = entry.config.name;
      for (const tool of entry.tools) {
        const name = uniqueName(mcpToolName(server, tool.name));
        specs.push({
          name,
          description: `[${server}] ${tool.title ?? tool.name}${tool.description ? ` — ${tool.description}` : ""}`,
          parameters: normalizeSchema(tool.inputSchema),
          schema: z.record(z.unknown()),
          requiresPermission: true,
          parallelSafe: true,
          preview: (args) => `MCP ${server}/${tool.name} ${JSON.stringify(args).slice(0, 200)}`,
          execute: async (raw, ctx) => this.callTool(server, tool.name, (raw ?? {}) as Record<string, unknown>, ctx.signal),
        });
      }
      if (entry.resources.length) {
        specs.push({
          name: uniqueName(mcpToolName(server, "list_resources")),
          description: `[${server}] List resources offered by this MCP server.`,
          parameters: { type: "object", properties: {} },
          schema: z.record(z.unknown()),
          requiresPermission: false,
          parallelSafe: true,
          execute: async () =>
            (entry.resources ?? []).map((r) => `${r.uri} — ${r.name}${r.mimeType ? ` (${r.mimeType})` : ""}`).join("\n") || "(no resources)",
        });
        specs.push({
          name: uniqueName(mcpToolName(server, "read_resource")),
          description: `[${server}] Read a resource by URI (see list_resources).`,
          parameters: { type: "object", properties: { uri: { type: "string" } }, required: ["uri"] },
          schema: z.object({ uri: z.string().min(1) }),
          requiresPermission: false,
          parallelSafe: true,
          execute: async (raw, ctx) => this.readResource(server, z.object({ uri: z.string().min(1) }).parse(raw).uri, ctx.signal),
        });
      }
    }
    (this.opts.onTools ?? setDynamicTools)(specs);
  }
}

export function formatMcpServers(servers: McpServerState[], errors: string[] = []): string {
  const lines: string[] = [];
  if (errors.length) lines.push(...errors.map((e) => `config error: ${e}`));
  if (!servers.length) {
    lines.push("(no MCP servers configured — add ~/.bigo/mcp.json or .bigo/mcp.json)");
    return lines.join("\n");
  }
  for (const s of servers) {
    const target = s.config.url ?? `${s.config.command ?? "?"}${s.config.args?.length ? ` ${s.config.args.join(" ")}` : ""}`;
    lines.push(
      `${s.config.name} [${s.status}] ${target} — ${s.tools.length} tool(s), ${s.resources.length} resource(s), ${s.prompts.length} prompt(s)`,
    );
    if (s.error) lines.push(`  ${s.error}`);
  }
  return lines.join("\n");
}

export function formatMcpServerDetail(state: McpServerState): string {
  const lines = [
    `${state.config.name} [${state.status}]`,
    ...(state.error ? [`Error: ${state.error}`] : []),
    state.tools.length ? "Tools:" : "Tools: (none)",
    ...state.tools.map((t) => `  ${t.name}${t.description ? ` — ${t.description}` : ""}`),
  ];
  if (state.resources.length) {
    lines.push("Resources:", ...state.resources.map((r) => `  ${r.uri} — ${r.name}`));
  }
  if (state.prompts.length) {
    lines.push(
      "Prompts (invoke as /mcp__<server>__<name> [args…]):",
      ...state.prompts.map((p) => `  ${mcpToolName(state.config.name, p.name)}${p.description ? ` — ${p.description}` : ""}`),
    );
  }
  return lines.join("\n");
}
