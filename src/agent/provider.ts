import {
  APP_NAME,
  DEFAULT_RETRIES,
  DEFAULT_TIMEOUT_MS,
  OPENROUTER_BASE_URL,
  PROVIDER_ERROR_BODY_CHARS,
  RETRY_BASE_MS,
  RETRY_MAX_MS,
} from "../config/constants.js";
import { readContextWindow, type ModelInfo, type Pricing, type Provider, type ProviderMessage, type ProviderResponse, type ToolCall, type ToolDefinition, type Usage } from "./types.js";
import type { ReasoningStyle, ThinkingLevel } from "../thinking.js";
import { repairOrphanedToolMessages } from "./context.js";

type DeltaToolCall = {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
};

type StreamChunk = {
  choices?: { delta?: { content?: string | null; tool_calls?: DeltaToolCall[] }; finish_reason?: string | null }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
    cost?: number;
    prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
    input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
    prompt_cache_hit_tokens?: number;
    prompt_cache_miss_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  error?: { message?: string };
};

/** Best-effort repair of malformed tool-call JSON from weak models: fences, trailing commas, python-ish literals, unbalanced closers. Returns the original when nothing parses. */
export function repairToolArguments(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "{}";
  try { JSON.parse(trimmed); return trimmed; } catch { /* repair below */ }
  let s = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  s = s.replace(/,\s*([}\]])/g, "$1");
  s = s.replace(/\bTrue\b/g, "true").replace(/\bFalse\b/g, "false").replace(/\bNone\b/g, "null");
  s = s.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_m, inner) => JSON.stringify(String(inner).replace(/\\'/g, "'")));
  // Close open strings/brackets left by truncation.
  let open: string[] = []; let inStr = false; let esc = false;
  for (const ch of s) {
    if (esc) { esc = false; continue; }
    if (ch === "\\" && inStr) { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === "{" || ch === "[") open.push(ch === "{" ? "}" : "]");
    else if (ch === "}" || ch === "]") { if (open[open.length-1] === ch) open.pop(); }
  }
  if (inStr) s += '"';
  // Drop a dangling key/value fragment after last comma before closing.
  s = s.replace(/,\s*$/, "");
  while (open.length) s += open.pop();
  try { JSON.parse(s); return s; } catch { return trimmed; }
}

export function normalizeUsage(usage: NonNullable<StreamChunk["usage"]>): Usage {
  const cachedTokens = usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens ??
    usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens;
  const cacheCreationTokens = usage.prompt_tokens_details?.cache_write_tokens ?? usage.input_tokens_details?.cache_write_tokens ??
    usage.cache_creation_input_tokens;
  const separateCache = usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined;
  const promptTokens = usage.prompt_tokens ?? (usage.input_tokens !== undefined
    ? usage.input_tokens + (separateCache ? (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) : 0)
    : (usage.prompt_cache_miss_tokens ?? 0) + (cachedTokens ?? 0) + (cacheCreationTokens ?? 0));
  const uncachedTokens = usage.prompt_cache_miss_tokens ??
    (cachedTokens === undefined && cacheCreationTokens === undefined ? undefined
      : Math.max(0, promptTokens - (cachedTokens ?? 0) - (cacheCreationTokens ?? 0)));
  return {
    promptTokens,
    completionTokens: usage.completion_tokens ?? usage.output_tokens ?? 0,
    ...(cachedTokens !== undefined ? { cachedTokens, cacheAccountedPromptTokens: promptTokens } : {}),
    ...(uncachedTokens !== undefined ? { uncachedTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(typeof usage.cost === "number" ? { costUsd: usage.cost } : {}),
  };
}

/** Accumulates streamed text and fragmented tool calls from an OpenAI-compatible SSE stream. */
export class StreamAssembler {
  content = "";
  usage?: Usage;
  finishReason?: string;
  private rawUsage?: StreamChunk["usage"];
  private calls = new Map<number, { id: string; name: string; args: string }>();

  apply(chunk: StreamChunk, onText?: (delta: string) => void): void {
    if (chunk.usage) {
      this.rawUsage = {
        ...this.rawUsage,
        ...chunk.usage,
        prompt_tokens_details: { ...this.rawUsage?.prompt_tokens_details, ...chunk.usage.prompt_tokens_details },
        input_tokens_details: { ...this.rawUsage?.input_tokens_details, ...chunk.usage.input_tokens_details },
      };
      this.usage = normalizeUsage(this.rawUsage);
    }
    const fr = chunk.choices?.[0]?.finish_reason;
    if (fr) this.finishReason = fr;
    const delta = chunk.choices?.[0]?.delta;
    if (!delta) return;
    if (delta.content) {
      this.content += delta.content;
      onText?.(delta.content);
    }
    for (const tc of delta.tool_calls ?? []) {
      const idx = tc.index ?? this.calls.size;
      const cur = this.calls.get(idx) ?? { id: "", name: "", args: "" };
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name += tc.function.name;
      if (tc.function?.arguments) cur.args += tc.function.arguments;
      this.calls.set(idx, cur);
    }
  }

  build(): ProviderResponse {
    const toolCalls: ToolCall[] = [...this.calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, c]) => ({
        id: c.id || `call_${Math.random().toString(36).slice(2)}`,
        type: "function" as const,
        function: { name: c.name, arguments: repairToolArguments(c.args || "{}") },
      }))
      .filter((c) => c.function.name !== "");
    return { content: this.content, toolCalls, usage: this.usage, ...(this.finishReason ? { finishReason: this.finishReason } : {}) };
  }
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
    /** True once any text/tool data was streamed to the caller; retries would duplicate output. */
    readonly emitted = false,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

export interface OpenRouterOptions {
  fetchFn?: typeof fetch;
  baseUrl?: string;
  /** Display name in errors (defaults to "Provider"). */
  name?: string;
  /** Send the X-Title header (OpenRouter attribution). */
  title?: boolean;
  /** Mark the system prompt with an ephemeral cache breakpoint (OpenRouter prompt caching). */
  cachePrompt?: boolean;
  reportStreamUsage?: boolean;
  /** Explicit `prompt_cache_key` sent on every request; `false` disables it. Default: derived from the system prompt + tools. */
  promptCacheKey?: string | false;
  /** Per-attempt deadline for the whole streamed response. */
  timeoutMs?: number;
  /** Extra attempts after the first failure (default 2). */
  maxRetries?: number;
  /** Model tried (with its own retries) after the primary model fails. */
  fallbackModel?: string;
  /** Drop live-list models that don't serve `/chat/completions` (per `supported_endpoints`). */
  chatCompletionsOnly?: boolean;
  /** How this backend accepts a thinking level (default "effort"). */
  reasoningStyle?: ReasoningStyle;
  sleepFn?: (ms: number) => Promise<void>;
  retryBaseMs?: number;
}

const isRetryableStatus = (s: number) => s === 429 || s >= 500;
const IMAGE_ERROR_RE = /\b(?:images?|image_url|vision|multimodal|input modalit(?:y|ies)|text.only)\b|\bcontent\b.{0,80}\bstring\b/i;

const NON_CHAT_MODEL_RE = /(embed|whisper|tts|audio|moderation|dall-e|image|rerank|classifier|speech|transcrib)/i;

function stableHash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Cache-routing key for the stable request prefix (system prompt + tool schemas). */
export function derivePromptCacheKey(messages: ProviderMessage[], tools: ToolDefinition[]): string {
  const system = messages.find((m) => m.role === "system")?.content ?? "";
  return `bigo-${stableHash(`${system}\n${JSON.stringify(tools)}`)}`;
}

/** OpenAI-compatible chat-completions backend (OpenRouter, OpenAI, Groq, Ollama, …). */
export class OpenAICompatibleProvider implements Provider {
  private temperature?: number;
  setTemperature(t: number) { this.temperature = t; }
  private fetchFn: typeof fetch;
  private baseUrl: string;
  private timeoutMs: number;
  private maxRetries: number;
  private fallbackModel?: string;
  private chatCompletionsOnly: boolean;
  private sleepFn: (ms: number) => Promise<void>;
  private retryBaseMs: number;
  private name: string;
  private title: boolean;
  private cachePrompt: boolean;
  private reportStreamUsage: boolean;
  private promptCacheKey: string | false | undefined;
  private reasoningStyle: ReasoningStyle;
  private thinkingLevel: ThinkingLevel = "off";
  private rejectedThinking = new Set<string>();
  private pricingCache = new Map<string, Pricing | undefined>();
  private modelsCache?: Promise<ModelInfo[]>;

  constructor(
    private apiKey: string | undefined,
    fetchFnOrOptions: typeof fetch | OpenRouterOptions = fetch,
    baseUrl?: string,
  ) {
    const opts: OpenRouterOptions =
      typeof fetchFnOrOptions === "function" ? { fetchFn: fetchFnOrOptions } : fetchFnOrOptions;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.baseUrl = baseUrl ?? opts.baseUrl ?? OPENROUTER_BASE_URL;
    this.name = opts.name ?? "Provider";
    this.title = opts.title ?? false;
    this.cachePrompt = opts.cachePrompt ?? false;
    this.reportStreamUsage = opts.reportStreamUsage ?? false;
    this.promptCacheKey = opts.promptCacheKey;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = opts.maxRetries ?? DEFAULT_RETRIES;
    this.fallbackModel = opts.fallbackModel;
    this.chatCompletionsOnly = opts.chatCompletionsOnly ?? false;
    this.reasoningStyle = opts.reasoningStyle ?? "effort";
    this.retryBaseMs = opts.retryBaseMs ?? RETRY_BASE_MS;
    this.sleepFn = opts.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private requestMessages(messages: ProviderMessage[]): unknown[] {
    return repairOrphanedToolMessages(messages).map(({ imageUrls, cacheBreakpoint, ...message }, index) => {
      if (message.role === "user" && imageUrls?.length) {
        return {
          ...message,
          content: [
            ...(message.content ? [{ type: "text", text: message.content }] : []),
            ...imageUrls.map((url) => ({ type: "image_url", image_url: { url } })),
          ],
        };
      }
      // Layered breakpoints: stable system prompt + the loop's explicit
      // rolling last-history marker. Image content arrays are never marked.
      const isSystemBreakpoint = this.cachePrompt && index === 0 && message.role === "system";
      const isRollingBreakpoint = this.cachePrompt && cacheBreakpoint === true && index > 0;
      if ((isSystemBreakpoint || isRollingBreakpoint) && typeof message.content === "string" && message.content) {
        return { ...message, content: [{ type: "text", text: message.content, cache_control: { type: "ephemeral" } }] };
      }
      return message;
    });
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      ...(this.title ? { "X-Title": APP_NAME } : {}),
      ...extra,
    };
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    if (!this.modelsCache) {
      const pending = this.fetchModels(signal);
      this.modelsCache = pending;
      pending.catch(() => {
        if (this.modelsCache === pending) this.modelsCache = undefined;
      });
    }
    return this.modelsCache;
  }

  private async fetchModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchModelsPage(signal ? AbortSignal.any([signal, controller.signal]) : controller.signal);
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      const timedOut = controller.signal.aborted;
      throw new ProviderError(
        timedOut ? `${this.name} models request timed out after ${this.timeoutMs}ms` : (err as Error).message,
        undefined,
        true,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchModelsPage(signal: AbortSignal): Promise<ModelInfo[]> {
    const res = await this.fetchFn(`${this.baseUrl}/models`, { headers: this.authHeaders(), signal });
    if (!res.ok) {
      throw new ProviderError(
        `${this.name} models request failed (${res.status})`,
        res.status,
        isRetryableStatus(res.status),
      );
    }
    const json = (await res.json()) as {
      data?: {
        id?: string;
        name?: string;
        context_length?: number;
        context_window?: number;
        max_context_length?: number;
        pricing?: { prompt?: string; completion?: string; input_cache_read?: string; input_cache_write?: string };
        supported_endpoints?: string[];
      }[];
    };
    return (json.data ?? [])
      .filter((m): m is typeof m & { id: string } => typeof m.id === "string" && m.id.length > 0)
      .filter((m) => !NON_CHAT_MODEL_RE.test(`${m.id} ${m.name ?? ""}`))
      .filter(
        (m) =>
          !this.chatCompletionsOnly ||
          !Array.isArray(m.supported_endpoints) ||
          m.supported_endpoints.includes("/chat/completions"),
      )
      .map((m) => {
        const prompt = Number(m.pricing?.prompt);
        const completion = Number(m.pricing?.completion);
        const cacheRead = Number(m.pricing?.input_cache_read ?? NaN);
        const cacheWrite = Number(m.pricing?.input_cache_write ?? NaN);
        return {
          id: m.id,
          ...(m.name && m.name !== m.id ? { name: m.name } : {}),
          contextLength: readContextWindow(m.context_length, m.context_window, m.max_context_length),
          ...(Number.isFinite(prompt) && Number.isFinite(completion)
            ? { pricing: {
                promptPerToken: prompt, completionPerToken: completion,
                ...(Number.isFinite(cacheRead) ? { cachedPromptPerToken: cacheRead } : {}),
                ...(Number.isFinite(cacheWrite) ? { cacheWritePerToken: cacheWrite } : {}),
              } }
            : {}),
        } satisfies ModelInfo;
      });
  }

  setFallbackModel(model: string | undefined): void {
    this.fallbackModel = model;
  }

  setThinkingLevel(level: ThinkingLevel): void {
    this.thinkingLevel = level;
  }

  async getPricing(model: string): Promise<Pricing | undefined> {
    if (this.pricingCache.has(model)) return this.pricingCache.get(model);
    let pricing: Pricing | undefined;
    try {
      pricing = (await this.listModels()).find((m) => m.id === model)?.pricing;
    } catch {
      return undefined;
    }
    this.pricingCache.set(model, pricing);
    return pricing;
  }

  async stream(
    model: string,
    messages: ProviderMessage[],
    tools: ToolDefinition[],
    onText: (delta: string) => void,
    signal?: AbortSignal,
  ): Promise<ProviderResponse> {
    const models = [model, ...(this.fallbackModel && this.fallbackModel !== model ? [this.fallbackModel] : [])];
    let lastErr: unknown;
    const level = this.thinkingLevel;
    for (const m of models) {
      try {
        return await this.streamWithRetries(m, messages, tools, onText, level, signal);
      } catch (err) {
        lastErr = err;
        if (signal?.aborted) throw err;
        // If output already reached the user, retrying/falling back would duplicate it.
        if (err instanceof ProviderError && err.emitted) throw err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private async streamWithRetries(
    model: string,
    messages: ProviderMessage[],
    tools: ToolDefinition[],
    onText: (delta: string) => void,
    level: ThinkingLevel,
    signal?: AbortSignal,
  ): Promise<ProviderResponse> {
    const thinkingKey = JSON.stringify([model, level]);
    let retryWithoutThinking = false;
    for (let attempt = 0; ; attempt++) {
      const sent = level === "off" ? "off" : this.reasoningStyle === "none" ? "unsupported"
        : retryWithoutThinking || this.rejectedThinking.has(thinkingKey) ? "rejected" : level;
      const reasoning = sent !== "off" && sent !== "unsupported" && sent !== "rejected";
      const hadCacheKey = this.promptCacheKey !== false;
      try {
        const fields = reasoning
          ? (this.reasoningStyle === "openrouter" ? { reasoning: { effort: sent } } : { reasoning_effort: sent })
          : {};
        const response = await this.streamOnce(model, messages, tools, onText, fields, signal);
        if (retryWithoutThinking) this.rejectedThinking.add(thinkingKey);
        return { ...response, model, thinking: { requested: level, sent } };
      } catch (err) {
        const pErr =
          err instanceof ProviderError
            ? err
            : new ProviderError((err as Error).message, undefined, true);
        // Some gateways reject unknown fields with a generic 400 that never names
        // prompt_cache_key: if we sent the key, drop it for this instance and
        // retry the same request without it (a genuinely bad request fails again).
        if ((pErr.status === 400 || pErr.status === 422) && hadCacheKey) {
          this.promptCacheKey = false;
          continue;
        }
        // Same self-healing for thinking fields a gateway rejects outright.
        if ((pErr.status === 400 || pErr.status === 422) && reasoning) {
          retryWithoutThinking = true;
          continue;
        }
        if (!pErr.retryable || pErr.emitted || attempt >= this.maxRetries) throw pErr;
        await this.sleepFn(Math.min(this.retryBaseMs * 2 ** attempt, RETRY_MAX_MS));
      }
    }
  }

  private async streamOnce(
    model: string,
    messages: ProviderMessage[],
    tools: ToolDefinition[],
    onText: (delta: string) => void,
    thinkingFields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ProviderResponse> {
    if (signal?.aborted) throw new ProviderError("Request aborted by user");
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let emitted = false;
    const emit = (d: string) => {
      emitted = true;
      onText(d);
    };
    const hasImages = messages.some((message) => message.imageUrls?.length);
    const imageRejection = () => `${this.name} rejected the image input. Switch to a vision-capable model and resend your prompt.`;

    const promptCacheKey =
      this.promptCacheKey === false
        ? undefined
        : (this.promptCacheKey ?? derivePromptCacheKey(messages, tools));

    try {
      const res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: this.authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          model,
          messages: this.requestMessages(messages),
          tools,
          stream: true,
          ...(this.reportStreamUsage ? { stream_options: { include_usage: true } } : {}),
          ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
          ...(this.temperature !== undefined ? { temperature: this.temperature } : {}),
          ...thinkingFields,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        let body = await res.text();
        if (hasImages) {
          body = body.replace(/data:image\/[^;,\s]+;base64,[\w+/=-]+/gi, "[image data]");
          if ([400, 404, 415, 422].includes(res.status) && IMAGE_ERROR_RE.test(body)) {
            throw new ProviderError(imageRejection(), res.status);
          }
        }
        throw new ProviderError(
          `${this.name} request failed (${res.status}): ${body.slice(0, PROVIDER_ERROR_BODY_CHARS)}`,
          res.status,
          isRetryableStatus(res.status),
        );
      }
      if (!res.body) throw new ProviderError(`${this.name} response had no body (streaming unsupported?)`);

      const assembler = new StreamAssembler();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      // Returns a response when the line terminates the stream ([DONE]).
      const handleLine = (line: string): ProviderResponse | undefined => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) return undefined;
        const data = trimmed.slice(5).trim();
        if (data === "[DONE]") return assembler.build();
        try {
          const chunk = JSON.parse(data) as StreamChunk;
          if (hasImages && chunk?.error?.message && IMAGE_ERROR_RE.test(chunk.error.message)) {
            throw new ProviderError(imageRejection(), undefined, false, emitted);
          }
          assembler.apply(chunk, emit);
        } catch (err) {
          if (err instanceof ProviderError) throw err;
        }
        return undefined;
      };

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const finished = handleLine(line);
          if (finished) return finished;
        }
      }
      // Gateways may close right after the last chunk, leaving it unterminated.
      buffer += decoder.decode();
      if (buffer.trim()) {
        const finished = handleLine(buffer);
        if (finished) return finished;
      }
      return assembler.build();
    } catch (err) {
      if (err instanceof ProviderError) {
        if (emitted && !err.emitted) throw new ProviderError(err.message, err.status, err.retryable, true);
        throw err;
      }
      if (signal?.aborted) {
        throw new ProviderError("Request aborted by user", undefined, false, emitted);
      }
      const timedOut = controller.signal.aborted;
      throw new ProviderError(
        timedOut ? `${this.name} request timed out after ${this.timeoutMs}ms` : (err as Error).message,
        undefined,
        true,
        emitted,
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
    }
  }
}

/** Backwards-compatible name for the original OpenRouter-only export. */
export { OpenAICompatibleProvider as OpenRouterProvider };
