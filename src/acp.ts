import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  AgentApp, ndJsonStream, PROTOCOL_VERSION, RequestError,
  type AgentContext, type ContentBlock, type McpServer, type PromptResponse, type RequestPermissionRequest,
  type SessionConfigOption, type SessionUpdate, type ToolCall, type ToolKind,
} from "@agentclientprotocol/sdk";
import { runAgent, type RunAgentOptions } from "./agent/loop.js";
import type { ModelInfo, PermissionFn, Provider } from "./agent/types.js";
import { ACP_MODEL_DISCOVERY_TIMEOUT_MS, PERMISSION_PREVIEW_CHARS } from "./config/constants.js";
import {
  isImage, MAX_IMAGE_BYTES, MAX_REQUEST_IMAGE_BYTES, MAX_REQUEST_IMAGES, type DraftImage,
} from "./images.js";
import { memoryIndexForPrompt } from "./learning/memory.js";
import { loadActivePromptAddendum } from "./learning/prompts.js";
import type { McpServerConfig } from "./mcp/config.js";
import { McpManager } from "./mcp/manager.js";
import { decidePermission, PERMISSION_MODES, type PermissionMode } from "./permissions.js";
import { buildSystemPrompt, scratchpadSection, todoSection } from "./prompt.js";
import { SessionStore } from "./session.js";
import { SubagentManager } from "./subagents/manager.js";
import { createTodoStore } from "./todo.js";
import { BackgroundTaskManager } from "./tools/background.js";
import { getTool, TOOLS, type ToolSpec } from "./tools/registry.js";
import { truncate } from "./util.js";

interface AcpOptions {
  provider: Provider;
  providerId: string;
  getProvider: (id: string) => Provider;
  configuredModel?: string;
  defaultModel: string;
  staticModels: readonly string[];
  getContextWindow: (modelId: string) => number | undefined;
  maxSteps: number;
  maxCostUsd?: number;
  instructions?: string;
  mode: PermissionMode;
  noSubagents: boolean;
  mcpEnabled: boolean;
  authError?: string;
}

interface AcpSession {
  cwd: string;
  store: SessionStore;
  mode: PermissionMode;
  model: ModelInfo;
  models: ReadonlyMap<string, ModelInfo>;
  readFiles: Set<string>;
  todos: ReturnType<typeof createTodoStore>;
  backgroundTasks: BackgroundTaskManager;
  subagents?: SubagentManager;
  mcp?: McpManager;
  mcpTools: ToolSpec[];
  active?: { controller: AbortController; finished: Promise<PromptResponse> };
}

const modes = PERMISSION_MODES.map(({ id, label, description }) => ({ id, name: label, description }));
const permissionOptions: RequestPermissionRequest["options"] = [
  { optionId: "allow", name: "Allow once", kind: "allow_once" },
  { optionId: "reject", name: "Reject once", kind: "reject_once" },
];
const toolKinds = new Map<string, ToolKind>([
  ["read_file", "read"], ["list_files", "read"], ["glob", "search"], ["grep", "search"],
  ["write_file", "edit"], ["edit_file", "edit"],
  ["multi_edit_file", "edit"], ["bash", "execute"], ["diagnostics", "execute"],
  ["web_search", "search"], ["web_fetch", "fetch"],
]);

async function loadModelCatalog(opts: AcpOptions) {
  let discovered: ModelInfo[] = [];
  if (!opts.authError && opts.provider.listModels) {
    const deadline = AbortSignal.timeout(ACP_MODEL_DISCOVERY_TIMEOUT_MS);
    discovered = await Promise.race([
      opts.provider.listModels(deadline).catch(() => []),
      new Promise<ModelInfo[]>((resolve) => {
        deadline.addEventListener("abort", () => resolve([]), { once: true });
      }),
    ]);
  }
  const available = discovered.length ? discovered : opts.staticModels.map((id) => ({ id }));
  const models = new Map(available.map((model) => [model.id, model]));
  const providerDefault = models.has(opts.defaultModel) ? opts.defaultModel : available[0]?.id;
  const defaultId = opts.configuredModel || providerDefault || opts.defaultModel;
  const defaultModel = models.get(defaultId) ?? { id: defaultId };
  if (defaultId) models.set(defaultId, defaultModel);
  return { models, defaultModel };
}

function modelOptions(model: ModelInfo, models: ReadonlyMap<string, ModelInfo>): SessionConfigOption[] {
  if (!models.size) return [];
  return [{
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model.id,
    options: [...models.values()].map(({ id, name }) => ({ value: id, name: name ?? id })),
  }];
}

function parsePrompt(blocks: ContentBlock[]): { task: string; images: DraftImage[] } {
  const text: string[] = [];
  const images: DraftImage[] = [];
  let imageBytes = 0;
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        text.push(block.text);
        break;
      case "resource_link":
        text.push(`[${block.title ?? block.name}](${block.uri})`);
        break;
      case "image": {
        const mediaType = block.mimeType;
        if (mediaType !== "image/png" && mediaType !== "image/jpeg" && mediaType !== "image/webp") {
          throw RequestError.invalidParams(undefined, `Unsupported image type: ${mediaType}`);
        }
        if (images.length >= MAX_REQUEST_IMAGES || block.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) {
          throw RequestError.invalidParams(undefined, "Too many or oversized image attachments");
        }
        const image: DraftImage = { bytes: Buffer.from(block.data, "base64"), mediaType };
        imageBytes += image.bytes.length;
        if (imageBytes > MAX_REQUEST_IMAGE_BYTES || !isImage(image)) {
          throw RequestError.invalidParams(undefined, "Invalid or oversized image attachment");
        }
        images.push(image);
        break;
      }
      default:
        throw RequestError.invalidParams(undefined, `Unsupported prompt content: ${block.type}`);
    }
  }
  const task = text.join("\n\n");
  if (!task.trim() && !images.length) throw RequestError.invalidParams(undefined, "Prompt is empty");
  return { task, images };
}

function clientMcpConfigs(servers: McpServer[], enabled: boolean): McpServerConfig[] {
  if (servers.length && !enabled) throw RequestError.invalidParams(undefined, "MCP is disabled");
  const names = new Set<string>();
  return servers.map((server) => {
    if (!("command" in server)) throw RequestError.invalidParams(undefined, "Only stdio MCP servers are supported");
    if (!server.command || !server.name || names.has(server.name)) {
      throw RequestError.invalidParams(undefined, "MCP servers need a command and a unique name");
    }
    names.add(server.name);
    return {
      source: "client",
      name: server.name,
      command: server.command,
      args: server.args,
      env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
    };
  });
}

async function workspaceRoot(cwd: string): Promise<string> {
  if (path.isAbsolute(cwd)) {
    const root = await realpath(cwd).catch(() => undefined);
    if (root && (await stat(root).catch(() => undefined))?.isDirectory()) return root;
  }
  throw RequestError.invalidParams(undefined, "cwd must be an absolute path to an existing directory");
}

function cancelSession(session: AcpSession): void {
  session.active?.controller.abort();
  session.subagents?.cancelAll();
  session.backgroundTasks.shutdownSync();
}

async function closeSession(session: AcpSession): Promise<void> {
  cancelSession(session);
  await Promise.allSettled([session.active?.finished, session.mcp?.shutdown()]);
}

async function runPrompt(
  opts: AcpOptions,
  session: AcpSession,
  client: AgentContext,
  prompt: ReturnType<typeof parsePrompt>,
  signal: AbortSignal,
): Promise<PromptResponse> {
  const { cwd, store, mode, model, mcpTools } = session;
  const filter = { scopedTools: mcpTools };
  const calls = new Map<string, ToolCall>();
  const key = (callId: string, subagentId?: string) => JSON.stringify([subagentId, callId]);
  let pendingUpdate = Promise.resolve();
  let updateError: unknown;
  let acceptingUpdates = true;
  const update = (message: SessionUpdate) => {
    if (!acceptingUpdates) return;
    pendingUpdate = pendingUpdate.then(() => client.notify("session/update", {
      sessionId: store.id, update: message,
    })).catch((error: unknown) => { updateError ??= error; });
  };
  const sendText = (text: string) => {
    if (text) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  };
  const onToolCall: NonNullable<RunAgentOptions["onToolCall"]> = (name, args, callId, subagentId) => {
    const toolCall: ToolCall = {
      toolCallId: randomUUID(),
      name,
      title: subagentId ? `${name} (${subagentId})` : name,
      kind: toolKinds.get(name) ?? "other",
      status: getTool(name, filter)?.requiresPermission ? "pending" : "in_progress",
      rawInput: args,
    };
    calls.set(key(callId, subagentId), toolCall);
    update({ sessionUpdate: "tool_call", ...toolCall });
  };
  const onToolResult: NonNullable<RunAgentOptions["onToolResult"]> = (name, output, isError, callId, subagentId) => {
    let call = calls.get(key(callId, subagentId));
    if (!call) {
      onToolCall(name, {}, callId, subagentId);
      call = calls.get(key(callId, subagentId))!;
    }
    calls.delete(key(callId, subagentId));
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: call.toolCallId,
      status: isError ? "failed" : "completed",
      content: [{ type: "content", content: { type: "text", text: output } }],
    });
  };
  const permission: PermissionFn = async ({ toolName, callId, args, preview, subagent, signal: toolSignal }) => {
    if (signal.aborted || toolSignal?.aborted) return false;
    const decision = decidePermission(mode, toolName, args, new Set(), undefined, filter);
    if (decision === "deny") return false;
    const call = callId === undefined ? undefined : calls.get(key(callId, subagent?.id));
    if (!call) return false;
    if (decision === "prompt") {
      await pendingUpdate;
      if (signal.aborted || toolSignal?.aborted || updateError) return false;
      const request: RequestPermissionRequest = {
        sessionId: store.id,
        options: permissionOptions,
        toolCall: {
          ...call,
          ...(preview ? {
            content: [{ type: "content", content: { type: "text", text: truncate(preview, PERMISSION_PREVIEW_CHARS) } }],
          } : {}),
        },
      };
      let allowed: boolean;
      try {
        const result = await client.request("session/request_permission", request, {
          cancellationSignal: toolSignal ?? signal, stopWaitingOnCancel: true,
        });
        allowed = result.outcome.outcome === "selected" && result.outcome.optionId === "allow";
      } catch {
        return false;
      }
      if (!allowed || signal.aborted || toolSignal?.aborted) return false;
    }
    update({ sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status: "in_progress" });
    return true;
  };

  try {
    const memorySnapshot = memoryIndexForPrompt(cwd);
    const pricing = model.pricing ?? await opts.provider.getPricing?.(model.id).catch(() => undefined);
    if (signal.aborted) return { stopReason: "cancelled" };
    const allowedTools = new Set([...TOOLS, ...mcpTools].map((tool) => tool.name));
    allowedTools.delete("ask_question");
    if (!session.subagents) {
      allowedTools.delete("delegate");
      allowedTools.delete("subagent_status");
    }
    const result = await runAgent({
      ...prompt,
      cwd,
      provider: opts.provider,
      providerId: opts.providerId,
      getProvider: opts.getProvider,
      model: model.id,
      contextWindowTokens: opts.getContextWindow(model.id) ?? model.contextLength,
      maxSteps: opts.maxSteps,
      maxCostUsd: opts.maxCostUsd,
      pricing,
      signal,
      permission,
      permissionMode: mode,
      session: store,
      readFiles: session.readFiles,
      todos: session.todos,
      backgroundTasks: session.backgroundTasks,
      subagentManager: session.subagents,
      allowedTools,
      scopedTools: mcpTools,
      requireVerification: true,
      systemPrompt: buildSystemPrompt(cwd, {
        customInstructions: opts.instructions,
        permissionMode: mode,
        memorySnapshot,
        promptAddendum: loadActivePromptAddendum(cwd),
      }) + "\n\nIn ACP sessions, ask the user in your reply if you need clarification.",
      memorySnapshot,
      getVolatileSection: () => `${scratchpadSection(store.scratchDir)}${todoSection(session.todos.items)}`,
      onText: sendText,
      onImageWarning: (message) => sendText(`\n${message}\n`),
      reportSubagentTools: true,
      onToolCall,
      onToolResult,
    });
    if (signal.aborted || result.interrupted) return { stopReason: "cancelled" };
    const lastReply = [...result.turnMessages].reverse().find(({ role }) => role === "assistant")?.content ?? "";
    if (result.text.startsWith(lastReply)) sendText(result.text.slice(lastReply.length));
    if (result.finishReason === "length") return { stopReason: "max_tokens" };
    if (result.finishReason === "content_filter") return { stopReason: "refusal" };
    return { stopReason: result.completed ? "end_turn" : "max_turn_requests" };
  } catch (error) {
    if (signal.aborted) return { stopReason: "cancelled" };
    throw RequestError.internalError(undefined, error instanceof Error ? error.message : String(error));
  } finally {
    if (signal.aborted) cancelSession(session);
    for (const { toolCallId } of calls.values()) {
      update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
    }
    acceptingUpdates = false;
    await pendingUpdate;
    if (updateError && !signal.aborted) throw updateError;
  }
}

export async function runAcp(opts: AcpOptions): Promise<void> {
  const sessions = new Map<string, AcpSession>();
  let modelCatalog: ReturnType<typeof loadModelCatalog> | undefined;
  const getModelCatalog = () => (modelCatalog ??= loadModelCatalog(opts));
  const getSession = (id: string) => {
    const session = sessions.get(id);
    if (!session) throw RequestError.resourceNotFound(id);
    return session;
  };
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

  const app = new AgentApp()
    .onRequest("initialize", () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "bigo", title: "BigO Harness", version },
      agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: { close: {}, options: {} } },
      authMethods: [],
    }))
    .onRequest("session/options", async ({ params }) => {
      if (params.sessionId != null) throw RequestError.resourceNotFound(params.sessionId);
      if (params.additionalDirectories?.length) throw RequestError.invalidParams(undefined, "Unsupported additional directories");
      await workspaceRoot(params.cwd);
      const { models, defaultModel } = await getModelCatalog();
      return {
        modes: { availableModes: modes, currentModeId: opts.mode },
        configOptions: modelOptions(defaultModel, models),
      };
    })
    .onRequest("session/new", async ({ params, signal }) => {
      if (opts.authError) throw RequestError.authRequired(undefined, opts.authError);
      if (params.additionalDirectories?.length || params.systemPrompt) {
        throw RequestError.invalidParams(undefined, "Unsupported session options");
      }
      const cwd = await workspaceRoot(params.cwd);
      const clientServers = clientMcpConfigs(params.mcpServers, opts.mcpEnabled);
      const initialOptions = new Map((params.configOptions ?? []).map(({ configId, value }) => [configId, value]));
      if (initialOptions.size !== (params.configOptions?.length ?? 0)) {
        throw RequestError.invalidParams(undefined, "Duplicate session config option");
      }
      const { models, defaultModel } = await getModelCatalog();
      const initialModel = initialOptions.get("model");
      const model = (typeof initialModel === "string" ? models.get(initialModel) : undefined) ?? defaultModel;
      signal.throwIfAborted();
      const session: AcpSession = {
        cwd,
        store: new SessionStore(undefined, cwd),
        mode: opts.mode,
        model,
        models,
        readFiles: new Set(),
        todos: createTodoStore(),
        backgroundTasks: new BackgroundTaskManager(),
        subagents: opts.noSubagents ? undefined : new SubagentManager({ cwd }),
        mcpTools: [],
      };
      sessions.set(session.store.id, session);
      try {
        if (opts.mcpEnabled) {
          session.mcp = new McpManager({
            cwd,
            clientServers,
            onTools: (tools) => { session.mcpTools = tools; },
            onLog: (line) => process.stderr.write(`${line}\n`),
          });
          const stop = () => { void session.mcp?.shutdown(); };
          signal.addEventListener("abort", stop, { once: true });
          try {
            await session.mcp.start();
          } finally {
            signal.removeEventListener("abort", stop);
          }
          signal.throwIfAborted();
          const failed = clientServers.find(({ name }) => session.mcp?.getServer(name)?.status !== "connected");
          if (failed) {
            const detail = session.mcp.getServer(failed.name)?.error;
            throw RequestError.internalError(undefined, `Could not connect MCP server ${failed.name}${detail ? `: ${detail}` : ""}`);
          }
        }
        return {
          sessionId: session.store.id,
          modes: { availableModes: modes, currentModeId: session.mode },
          configOptions: modelOptions(session.model, session.models),
        };
      } catch (error) {
        sessions.delete(session.store.id);
        await closeSession(session);
        throw error;
      }
    })
    .onRequest("session/set_mode", ({ params }) => {
      const session = getSession(params.sessionId);
      const mode = modes.find(({ id }) => id === params.modeId);
      if (!mode) throw RequestError.invalidParams(undefined, `Unknown permission mode: ${params.modeId}`);
      if (session.active) throw RequestError.invalidRequest(undefined, "Cannot change mode during a prompt");
      session.mode = mode.id;
    })
    .onRequest("session/set_config_option", ({ params }) => {
      const session = getSession(params.sessionId);
      if (session.active) throw RequestError.invalidRequest(undefined, "Cannot change model during a prompt");
      const model = typeof params.value === "string" ? session.models.get(params.value) : undefined;
      if (params.configId !== "model" || !model) {
        throw RequestError.invalidParams(undefined, "Unknown session config option or model");
      }
      session.model = model;
      return { configOptions: modelOptions(session.model, session.models) };
    })
    .onRequest("session/prompt", async ({ params, client, signal }) => {
      const session = getSession(params.sessionId);
      if (session.active) throw RequestError.invalidRequest(undefined, "A prompt is already running in this session");
      const prompt = parsePrompt(params.prompt);
      const controller = new AbortController();
      const turnSignal = AbortSignal.any([controller.signal, signal]);
      const finished = runPrompt(opts, session, client, prompt, turnSignal);
      session.active = { controller, finished };
      try {
        const result = await finished;
        return turnSignal.aborted ? { stopReason: "cancelled" } : result;
      } finally {
        session.active = undefined;
      }
    })
    .onNotification("session/cancel", ({ params }) => {
      const session = sessions.get(params.sessionId);
      if (session) cancelSession(session);
    })
    .onRequest("session/close", async ({ params }) => {
      const session = getSession(params.sessionId);
      sessions.delete(params.sessionId);
      await closeSession(session);
    });

  const input = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
  const stream = ndJsonStream(Writable.toWeb(process.stdout), input);
  const connection = app.connect(stream);
  const stop = () => connection.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await connection.closed;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await Promise.all([...sessions.values()].map(closeSession));
  }
}
