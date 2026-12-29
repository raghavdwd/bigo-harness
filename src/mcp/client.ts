import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import { SECRET_ENV_KEYS } from "../config/env.js";
import { killProcessTree } from "../util.js";
import type { McpTokenProvider } from "./oauth.js";

export type JsonRpcMessage = {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
};

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_TIMEOUT_MS = 30_000;

abstract class JsonRpcPeer {
  onNotification?: (method: string, params: unknown) => void;
  protected pending = new Map<number, Pending>();
  protected nextId = 1;

  protected allocId(): number {
    return this.nextId++;
  }

  protected handleMessage(msg: JsonRpcMessage): void {
    if (typeof msg.id === "number") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new Error(`MCP error ${msg.error.code ?? "?"}: ${msg.error.message ?? "unknown error"}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === "string") this.onNotification?.(msg.method, msg.params);
  }

  protected registerRequest(id: number, method: string, timeoutMs: number): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  protected rejectAll(err: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
  }

  protected abstract send(message: JsonRpcMessage): void | Promise<void>;

  async request(method: string, params: unknown, timeoutMs = DEFAULT_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const id = this.allocId();
    const promise = this.registerRequest(id, method, timeoutMs);
    const removePending = () => {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      return pending;
    };
    const cancel = () => {
      const pending = removePending();
      if (!pending) return;
      pending.reject(new Error("MCP request cancelled"));
      try {
        this.notify("notifications/cancelled", { requestId: id });
      } catch {
        // The transport may already be closed.
      }
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const send = Promise.resolve().then(() => this.send({ jsonrpc: "2.0", id, method, params }));
      const [result] = await Promise.all([promise, send]);
      return result;
    } finally {
      removePending();
      signal?.removeEventListener("abort", cancel);
    }
  }

  notify(method: string, params?: unknown): void {
    void this.send({ jsonrpc: "2.0", method, params });
  }

  abstract close(): Promise<void>;
}

export interface StdioTransportOptions {
  cwd: string;
  env?: Record<string, string>;
  onStderr?: (line: string) => void;
}

function mcpEnv(overrides?: Record<string, string>): NodeJS.ProcessEnv {
  const secrets = new Set<string>(SECRET_ENV_KEYS);
  const base: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!secrets.has(k) && v !== undefined) base[k] = v;
  }
  return { ...base, ...(overrides ?? {}) };
}

export class StdioTransport extends JsonRpcPeer {
  private child: ChildProcess;
  private closed = false;

  constructor(command: string, args: string[], opts: StdioTransportOptions) {
    super();
    this.child = spawn(command, args, {
      cwd: opts.cwd,
      env: mcpEnv(opts.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines = readline.createInterface({ input: this.child.stdout! });
    lines.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        this.handleMessage(JSON.parse(trimmed) as JsonRpcMessage);
      } catch {
        opts.onStderr?.(trimmed);
      }
    });
    const errLines = readline.createInterface({ input: this.child.stderr! });
    errLines.on("line", (line) => opts.onStderr?.(line));
    const fail = (err: Error) => {
      if (this.closed) return;
      this.closed = true;
      this.rejectAll(err);
    };
    this.child.on("error", (err) => fail(new Error(`MCP server failed to start (${command}): ${err.message}`)));
    this.child.on("exit", (code) => fail(new Error(`MCP server exited (code ${code})`)));
  }

  protected send(message: JsonRpcMessage): void {
    if (this.closed || !this.child.stdin?.writable) throw new Error("MCP server is not running");
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll(new Error("MCP server closed"));
    try {
      this.child.stdin?.end();
    } catch {
      // already gone
    }
    killProcessTree(this.child, "SIGTERM");
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      this.child.once("exit", done);
      this.child.once("close", done);
      const timer = setTimeout(() => {
        killProcessTree(this.child, "SIGKILL");
        resolve();
      }, 2000);
      timer.unref?.();
    });
  }

  /** Synchronous kill for process-exit cleanup. */
  terminateSync(): void {
    killProcessTree(this.child, "SIGKILL");
  }
}

export interface HttpTransportOptions {
  url: string;
  headers?: Record<string, string>;
  fetchFn?: typeof fetch;
  tokenProvider?: McpTokenProvider;
}

export class HttpTransport extends JsonRpcPeer {
  private sessionId?: string;

  constructor(private opts: HttpTransportOptions) {
    super();
  }

  private get fetchFn(): typeof fetch {
    return this.opts.fetchFn ?? fetch;
  }

  private parseResourceMetadata(header: string | null): string | undefined {
    return /resource_metadata=["']([^"']+)["']/.exec(header ?? "")?.[1];
  }

  private async post(message: JsonRpcMessage, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(this.opts.headers ?? {}),
      };
      if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
      const token = this.opts.tokenProvider ? await this.opts.tokenProvider.accessToken() : undefined;
      if (token) headers.Authorization = `Bearer ${token}`;
      const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const res = await this.fetchFn(this.opts.url, { method: "POST", headers, body: JSON.stringify(message), signal: requestSignal });
      const sid = res.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  protected async send(message: JsonRpcMessage): Promise<void> {
    // Notifications are fire-and-forget; errors are swallowed by notify().
    await this.post(message, DEFAULT_TIMEOUT_MS).catch(() => undefined);
  }

  override async request(method: string, params: unknown, timeoutMs = DEFAULT_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const id = this.allocId();
    const body = { jsonrpc: "2.0", id, method, params };
    let res = await this.post(body, timeoutMs, signal).catch((err) => {
      signal?.throwIfAborted();
      throw new Error(
        `MCP HTTP request failed: ${err instanceof Error && err.name === "AbortError" ? `timed out after ${timeoutMs}ms` : String(err)}`,
      );
    });
    if (res.status === 401 && this.opts.tokenProvider) {
      const meta = this.parseResourceMetadata(res.headers.get("www-authenticate"));
      if (meta) this.opts.tokenProvider.setResourceMetadataUrl(meta);
      this.opts.tokenProvider.invalidate();
      await res.text().catch(() => "");
      res = await this.post(body, timeoutMs, signal);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`MCP HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();
    const messages = contentType.includes("text/event-stream")
      ? text
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => {
            try {
              return JSON.parse(l.slice(5).trim()) as JsonRpcMessage;
            } catch {
              return null;
            }
          })
          .filter((m): m is JsonRpcMessage => m !== null)
      : [JSON.parse(text) as JsonRpcMessage];
    for (const msg of messages) {
      if (msg.id !== id) {
        this.handleMessage(msg);
        continue;
      }
      if (msg.error) throw new Error(`MCP error ${msg.error.code ?? "?"}: ${msg.error.message ?? "unknown error"}`);
      return msg.result;
    }
    throw new Error(`MCP HTTP response had no result for ${method} (id ${id})`);
  }

  async close(): Promise<void> {
    this.rejectAll(new Error("MCP server closed"));
  }
}

export type McpTransport = StdioTransport | HttpTransport;
