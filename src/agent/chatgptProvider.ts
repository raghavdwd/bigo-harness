import { DEFAULT_RETRIES, DEFAULT_TIMEOUT_MS, RETRY_BASE_MS, RETRY_MAX_MS, PROVIDER_ERROR_BODY_CHARS } from "../config/constants.js";
import { getChatGPTAccessToken, ChatGPTAuthError } from "../config/chatgptAuth.js";
import type { ThinkingLevel } from "../thinking.js";
import { repairOrphanedToolMessages } from "./context.js";
import { normalizeUsage, ProviderError } from "./provider.js";
import { readContextWindow, type ModelInfo, type Provider, type ProviderMessage, type ProviderResponse, type ToolCall, type ToolDefinition, type Usage } from "./types.js";

export const CHATGPT_BASE_URL = "https://api.openai.com/v1";
export const CHATGPT_STATIC_MODELS = ["gpt-5.5", "gpt-5.4", "gpt-5.3-codex", "gpt-5.2-codex", "gpt-5.1-codex", "gpt-5-codex", "gpt-5", "gpt-4o", "gpt-4o-mini"];

export interface ChatGPTProviderOptions {
  fetchFn?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  getAccessToken?: (opts?: { forceRefresh?: boolean }) => Promise<string>;
  env?: NodeJS.ProcessEnv;
}

type AnyRecord = Record<string, any>;

export function toResponsesInput(messages: ProviderMessage[]): { instructions?: string; input: AnyRecord[] } {
  const repaired = repairOrphanedToolMessages(messages);
  const instructions = repaired.filter((m) => m.role === "system").map((m) => m.content ?? "").filter(Boolean).join("\n\n") || undefined;
  const input: AnyRecord[] = [];
  for (const m of repaired) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      input.push({ type: "function_call_output", call_id: m.tool_call_id ?? "", output: m.content ?? "" });
      continue;
    }
    if (m.role === "assistant" && m.tool_calls?.length) {
      for (const tc of m.tool_calls) {
        input.push({ type: "function_call", call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments ?? "" });
      }
      if (m.content) input.push({ role: "assistant", content: [{ type: "output_text", text: m.content }] });
      continue;
    }
    if (m.role === "user" && m.imageUrls?.length) {
      input.push({
        role: "user",
        content: [
          ...(m.content ? [{ type: "input_text", text: m.content }] : []),
          ...m.imageUrls.map((url) => ({ type: "input_image", image_url: url })),
        ],
      });
      continue;
    }
    const role = m.role === "assistant" ? "assistant" : "user";
    input.push({
      role,
      content: m.content ? [{ type: role === "assistant" ? "output_text" : "input_text", text: m.content }] : [],
    });
  }
  return { instructions, input };
}

export function toResponsesTools(tools: ToolDefinition[]): AnyRecord[] {
  return tools.map((t) => ({
    type: "function",
    name: t.function.name,
    description: t.function.description,
    parameters: t.function.parameters,
    strict: false,
  }));
}

const isRetryable = (s: number) => s === 429 || s >= 500;
export const PLAN_LIMIT_MESSAGE =
  "ChatGPT plan usage limit reached for BigO (subscription_sharing_usage_limit_exceeded). Check ChatGPT Settings > Usage for your app limits, or switch providers/models and retry.";

export class ChatGPTResponsesProvider implements Provider {
  private fetchFn: typeof fetch;
  private baseUrl: string;
  private timeoutMs: number;
  private maxRetries: number;
  private retryBaseMs: number;
  private sleepFn: (ms: number) => Promise<void>;
  private getToken: (opts?: { forceRefresh?: boolean }) => Promise<string>;
  private thinkingLevel: ThinkingLevel = "off";
  private rejectedThinking = new Set<string>();

  constructor(opts: ChatGPTProviderOptions = {}) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.baseUrl = (opts.baseUrl ?? CHATGPT_BASE_URL).replace(/\/$/, "");
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = opts.maxRetries ?? DEFAULT_RETRIES;
    this.retryBaseMs = opts.retryBaseMs ?? RETRY_BASE_MS;
    this.sleepFn = opts.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.getToken = opts.getAccessToken ?? ((o) => getChatGPTAccessToken(opts.env ?? process.env, { fetchFn: this.fetchFn, forceRefresh: o?.forceRefresh }));
  }

  setThinkingLevel(level: ThinkingLevel): void {
    this.thinkingLevel = level;
  }

  // Plan usage is billed to the subscription, not per-token dollars.
  async getPricing(): Promise<undefined> {
    return undefined;
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    let token: string;
    try {
      token = await this.getToken();
    } catch {
      return CHATGPT_STATIC_MODELS.map((id) => ({ id }));
    }
    try {
      const res = await this.fetchFn(`${this.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal,
      });
      if (!res.ok) throw new Error(`models ${res.status}`);
      const json = (await res.json()) as AnyRecord;
      const raw: AnyRecord[] = Array.isArray(json.models) ? json.models : Array.isArray(json.data) ? json.data : [];
      const models = raw
        .map((m) => {
          const id = String(m.slug ?? m.id ?? "");
          const visibility = String(m.visibility ?? "list");
          return { m, id, visibility };
        })
        .filter((x) => x.id && x.visibility !== "hidden")
        .filter((x) => !/(embed|whisper|tts|audio|moderation|dall-e|rerank|classifier|speech|transcrib)/i.test(x.id))
        .map((x) => ({
          id: x.id,
          name: typeof x.m.display_name === "string" ? x.m.display_name : typeof x.m.name === "string" ? x.m.name : undefined,
          contextLength: readContextWindow(x.m.context_window, x.m.context_length, x.m.max_context_length),
        } satisfies ModelInfo));
      return models.length ? models : CHATGPT_STATIC_MODELS.map((id) => ({ id }));
    } catch {
      return CHATGPT_STATIC_MODELS.map((id) => ({ id }));
    }
  }

  async stream(model: string, messages: ProviderMessage[], tools: ToolDefinition[], onText: (delta: string) => void, signal?: AbortSignal): Promise<ProviderResponse> {
    let lastErr: unknown;
    let refreshed = false;
    const requested = this.thinkingLevel;
    const key = JSON.stringify([model, requested]);
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const sent = this.rejectedThinking.has(key) ? "rejected" : requested;
      try {
        const response = await this.streamOnce(model, messages, tools, onText, refreshed, sent === "rejected" ? "off" : sent, signal);
        return { ...response, model, thinking: { requested, sent } };
      } catch (err) {
        lastErr = err;
        if (signal?.aborted) throw err;
        if (err instanceof ChatGPTAuthError) throw new ProviderError(err.message, 401, false);
        if (err instanceof ProviderError) {
          if ((err.status === 400 || err.status === 422) && sent !== "off" && sent !== "rejected" &&
              /reasoning|effort/i.test(err.message)) {
            this.rejectedThinking.add(key);
            attempt--;
            continue;
          }
          if (err.status === 401 && !refreshed) {
            refreshed = true;
            try {
              await this.getToken({ forceRefresh: true });
              attempt--; // refresh retry does not consume the retry budget
              continue;
            } catch {
              throw err;
            }
          }
          const emitted = (err as ProviderError).emitted;
          if (!err.retryable || emitted || attempt === this.maxRetries) throw err;
          await this.sleepFn(Math.min(RETRY_MAX_MS, this.retryBaseMs * 2 ** attempt));
          continue;
        }
        throw err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new ProviderError(String(lastErr));
  }

  private async streamOnce(model: string, messages: ProviderMessage[], tools: ToolDefinition[], onText: (delta: string) => void, forceRefresh: boolean, thinking: ThinkingLevel, signal?: AbortSignal): Promise<ProviderResponse> {
    if (signal?.aborted) throw new ProviderError("Request aborted by user");
    const token = await this.getToken(forceRefresh ? { forceRefresh: true } : undefined);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let emitted = false;
    const emit = (d: string) => { emitted = true; onText(d); };
    try {
      const { instructions, input } = toResponsesInput(messages);
      const body: AnyRecord = {
        model,
        input,
        stream: true,
        store: false,
        ...(instructions ? { instructions } : {}),
        ...(tools.length ? { tools: toResponsesTools(tools) } : {}),
        ...(thinking !== "off" ? { reasoning: { effort: thinking } } : {}),
      };
      const res = await this.fetchFn(`${this.baseUrl}/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        let code = ""; let msg = "";
        try { const j = JSON.parse(text); code = String(j.error?.code ?? j.code ?? ""); msg = String(j.error?.message ?? j.message ?? ""); } catch { msg = text.slice(0, PROVIDER_ERROR_BODY_CHARS); }
        if (code === "subscription_sharing_usage_limit_exceeded" || /subscription_sharing_usage_limit_exceeded/.test(text)) {
          throw new ProviderError(PLAN_LIMIT_MESSAGE, res.status, false, emitted);
        }
        throw new ProviderError(`ChatGPT models request failed (${res.status})${msg ? `: ${msg.slice(0, PROVIDER_ERROR_BODY_CHARS)}` : ""}`, res.status, isRetryable(res.status), emitted);
      }
      if (!res.body) throw new ProviderError("ChatGPT responses request returned no body", res.status, true, emitted);

      let content = "";
      const calls = new Map<string, ToolCall>();
      const order: string[] = [];
      const ensureCall = (key: string, callId?: string, name?: string) => {
        if (!calls.has(key)) { calls.set(key, { id: callId ?? key, type: "function", function: { name: name ?? "", arguments: "" } }); order.push(key); }
        const c = calls.get(key)!;
        if (callId) c.id = callId;
        if (name) c.function.name = name;
        return c;
      };
      let usage: Usage | undefined;
      let completedOutput: AnyRecord[] = [];

      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const handleData = (data: string) => {
        if (data === "[DONE]") return;
        let ev: AnyRecord;
        try { ev = JSON.parse(data); } catch { return; }
        const type = String(ev.type ?? "");
        if (type === "response.output_text.delta" && typeof ev.delta === "string" && ev.delta) { content += ev.delta; emit(ev.delta); }
        else if (type === "response.output_item.added" && ev.item?.type === "function_call") {
          ensureCall(String(ev.item.id ?? ev.item.call_id ?? ""), ev.item.call_id, ev.item.name);
        } else if (type === "response.function_call_arguments.delta") {
          const c = ensureCall(String(ev.item_id ?? ""), undefined, ev.name);
          c.function.arguments += String(ev.delta ?? "");
        } else if (type === "response.function_call_arguments.done") {
          const c = ensureCall(String(ev.item_id ?? ""), undefined, ev.name);
          if (typeof ev.arguments === "string") c.function.arguments = ev.arguments;
        } else if (type === "response.output_item.done" && ev.item?.type === "function_call") {
          const c = ensureCall(String(ev.item.id ?? ev.item.call_id ?? ""), ev.item.call_id, ev.item.name);
          if (typeof ev.item.arguments === "string" && ev.item.arguments) c.function.arguments = ev.item.arguments;
        } else if (type === "response.completed") {
          if (ev.response?.usage) usage = normalizeUsage(ev.response.usage);
          if (Array.isArray(ev.response?.output)) completedOutput = ev.response.output;
        } else if (type === "response.failed" || type === "error") {
          const errObj = ev.response?.error ?? ev.error ?? {};
          const code = String(errObj.code ?? ""); const msg = String(errObj.message ?? "request failed");
          if (code === "subscription_sharing_usage_limit_exceeded") throw new ProviderError(PLAN_LIMIT_MESSAGE, undefined, false, emitted);
          throw new ProviderError(`ChatGPT responses request failed: ${msg}`, undefined, false, emitted);
        }
      };

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx).trim(); buffer = buffer.slice(idx + 1);
          if (line.startsWith("data:")) handleData(line.slice(5).trim());
        }
      }
      buffer += decoder.decode();
      if (buffer.trim().startsWith("data:")) handleData(buffer.trim().slice(5).trim());

      // Fall back to the completed payload for anything deltas missed.
      for (const item of completedOutput) {
        if (item.type === "function_call") {
          const c = ensureCall(String(item.id ?? item.call_id ?? ""), item.call_id, item.name);
          if (typeof item.arguments === "string" && item.arguments) c.function.arguments = item.arguments;
        } else if (item.type === "message" && !content && Array.isArray(item.content)) {
          for (const part of item.content) if (part.type === "output_text" && typeof part.text === "string") { content += part.text; }
        }
      }
      const toolCalls = order.map((k) => calls.get(k)!).filter((c) => c.function.name);
      return { content, toolCalls, usage };
    } catch (err) {
      if (controller.signal.aborted && !signal?.aborted) throw new ProviderError(`ChatGPT responses request timed out after ${this.timeoutMs}ms`, undefined, true, emitted);
      if (err instanceof ProviderError) throw err;
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
