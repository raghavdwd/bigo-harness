import {
  APP_NAME,
  DEFAULT_RETRIES,
  DEFAULT_TIMEOUT_MS,
  OPENROUTER_BASE_URL,
  PROVIDER_ERROR_BODY_CHARS,
  RETRY_BASE_MS,
  RETRY_MAX_MS,
} from "../config/constants.js";
import type { Message, ModelInfo, Pricing, Provider, ProviderResponse, ToolCall, ToolDefinition, Usage } from "./types.js";

type DeltaToolCall = {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
};

type StreamChunk = {
  choices?: { delta?: { content?: string | null; tool_calls?: DeltaToolCall[] } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
};

/** Accumulates streamed text and fragmented tool calls from an OpenAI-compatible SSE stream. */
export class StreamAssembler {
  content = "";
  usage?: Usage;
  private calls = new Map<number, { id: string; name: string; args: string }>();

  apply(chunk: StreamChunk, onText?: (delta: string) => void): void {
    if (chunk.usage) {
      this.usage = {
        promptTokens: chunk.usage.prompt_tokens ?? 0,
        completionTokens: chunk.usage.completion_tokens ?? 0,
        ...(typeof chunk.usage.cost === "number" ? { costUsd: chunk.usage.cost } : {}),
      };
    }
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
        function: { name: c.name, arguments: c.args || "{}" },
      }))
      .filter((c) => c.function.name !== "");
    return { content: this.content, toolCalls, usage: this.usage };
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
  /** Per-attempt deadline for the whole streamed response. */
  timeoutMs?: number;
  /** Extra attempts after the first failure (default 2). */
  maxRetries?: number;
  /** Model tried (with its own retries) after the primary model fails. */
  fallbackModel?: string;
  /** Drop live-list models that don't serve `/chat/completions` (per `supported_endpoints`). */
  chatCompletionsOnly?: boolean;
  sleepFn?: (ms: number) => Promise<void>;
  retryBaseMs?: number;
}

const isRetryableStatus = (s: number) => s === 429 || s >= 500;

const NON_CHAT_MODEL_RE = /(embed|whisper|tts|audio|moderation|dall-e|image|rerank|classifier|speech|transcrib)/i;

/** OpenAI-compatible chat-completions backend (OpenRouter, OpenAI, Groq, Ollama, …). */
export class OpenAICompatibleProvider implements Provider {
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
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = opts.maxRetries ?? DEFAULT_RETRIES;
    this.fallbackModel = opts.fallbackModel;
    this.chatCompletionsOnly = opts.chatCompletionsOnly ?? false;
    this.retryBaseMs = opts.retryBaseMs ?? RETRY_BASE_MS;
    this.sleepFn = opts.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private withCacheMarkers(messages: Message[]): unknown[] {
    if (!this.cachePrompt) return messages;
    return messages.map((m, i) =>
      i === 0 && m.role === "system" && typeof m.content === "string" && m.content
        ? { ...m, content: [{ type: "text", text: m.content, cache_control: { type: "ephemeral" } }] }
        : m,
    );
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      ...(this.title ? { "X-Title": APP_NAME } : {}),
      ...extra,
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    this.modelsCache ??= this.fetchModels();
    return this.modelsCache;
  }

  private async fetchModels(): Promise<ModelInfo[]> {
    const res = await this.fetchFn(`${this.baseUrl}/models`, { headers: this.authHeaders() });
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
        pricing?: { prompt?: string; completion?: string };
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
        return {
          id: m.id,
          ...(m.name && m.name !== m.id ? { name: m.name } : {}),
          ...((m.context_length ?? m.context_window) ? { contextLength: m.context_length ?? m.context_window } : {}),
          ...(Number.isFinite(prompt) && Number.isFinite(completion)
            ? { pricing: { promptPerToken: prompt, completionPerToken: completion } }
            : {}),
        } satisfies ModelInfo;
      });
  }

  setFallbackModel(model: string | undefined): void {
    this.fallbackModel = model;
  }

  async getPricing(model: string): Promise<Pricing | undefined> {
    if (this.pricingCache.has(model)) return this.pricingCache.get(model);
    let pricing: Pricing | undefined;
    try {
      pricing = (await this.listModels()).find((m) => m.id === model)?.pricing;
    } catch {
      pricing = undefined;
    }
    this.pricingCache.set(model, pricing);
    return pricing;
  }

  async stream(
    model: string,
    messages: Message[],
    tools: ToolDefinition[],
    onText: (delta: string) => void,
    signal?: AbortSignal,
  ): Promise<ProviderResponse> {
    const models = [model, ...(this.fallbackModel && this.fallbackModel !== model ? [this.fallbackModel] : [])];
    let lastErr: unknown;
    for (const m of models) {
      try {
        return await this.streamWithRetries(m, messages, tools, onText, signal);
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
    messages: Message[],
    tools: ToolDefinition[],
    onText: (delta: string) => void,
    signal?: AbortSignal,
  ): Promise<ProviderResponse> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.streamOnce(model, messages, tools, onText, signal);
      } catch (err) {
        const pErr =
          err instanceof ProviderError
            ? err
            : new ProviderError((err as Error).message, undefined, true);
        if (!pErr.retryable || pErr.emitted || attempt >= this.maxRetries) throw pErr;
        await this.sleepFn(Math.min(this.retryBaseMs * 2 ** attempt, RETRY_MAX_MS));
      }
    }
  }

  private async streamOnce(
    model: string,
    messages: Message[],
    tools: ToolDefinition[],
    onText: (delta: string) => void,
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

    try {
      const res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: this.authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ model, messages: this.withCacheMarkers(messages), tools, stream: true }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const body = await res.text();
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

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const data = trimmed.slice(5).trim();
          if (data === "[DONE]") return assembler.build();
          try {
            assembler.apply(JSON.parse(data) as StreamChunk, emit);
          } catch {
            // Ignore malformed/keepalive lines; real errors surface as missing content.
          }
        }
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
