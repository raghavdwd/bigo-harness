import type { ImageAttachment } from "../images.js";
import type { ThinkingLevel } from "../thinking.js";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  images?: ImageAttachment[];
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export type ProviderMessage = Omit<Message, "images"> & {
  imageUrls?: string[];
  /** Explicit cache breakpoint: provider marks this message ephemeral (rolling last-history). */
  cacheBreakpoint?: boolean;
};

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  /** Prompt tokens of the most recent single provider request (context-meter input). */
  lastPromptTokens?: number;
  /** Prompt tokens served from the provider's prefix cache (subset of promptTokens), when reported. */
  cachedTokens?: number;
  uncachedTokens?: number;
  /** Only input from requests with cache-read statistics contributes to the hit rate. */
  cacheAccountedPromptTokens?: number;
  /** Prompt tokens written to the provider's cache, when reported (Anthropic-style fields). */
  cacheCreationTokens?: number;
  costUsd?: number;
  /** Estimated portion of costUsd, when any request used model pricing. */
  estimatedCostUsd?: number;
  unpricedRequests?: number;
}

/** Per-token prices, used to estimate cost when the API doesn't report it. */
export interface Pricing {
  promptPerToken: number;
  completionPerToken: number;
  /** Optional cached-input price; estimates bill cached tokens at promptPerToken when absent. */
  cachedPromptPerToken?: number;
  cacheWritePerToken?: number;
}

export function estimateCost(usage: Usage, pricing?: Pricing): number | undefined {
  if (usage.costUsd !== undefined) return usage.costUsd;
  if (!pricing) return undefined;
  const cached = Math.min(usage.cachedTokens ?? 0, usage.promptTokens);
  const writes = Math.min(usage.cacheCreationTokens ?? 0, usage.promptTokens - cached);
  const uncached = usage.promptTokens - cached - writes;
  return (
    uncached * pricing.promptPerToken +
    cached * (pricing.cachedPromptPerToken ?? pricing.promptPerToken) +
    writes * (pricing.cacheWritePerToken ?? pricing.promptPerToken) +
    usage.completionTokens * pricing.completionPerToken
  );
}

export function priceUsage(usage: Usage | undefined, pricing?: Pricing): Usage {
  if (!usage) return { promptTokens: 0, completionTokens: 0, unpricedRequests: 1 };
  if (usage.costUsd !== undefined) return usage;
  const costUsd = estimateCost(usage, pricing);
  return costUsd === undefined
    ? { ...usage, unpricedRequests: 1 }
    : { ...usage, costUsd, estimatedCostUsd: costUsd };
}

export function addUsage(total: Usage, usage: Usage): Usage {
  const combined: Usage = {
    promptTokens: total.promptTokens + usage.promptTokens,
    completionTokens: total.completionTokens + usage.completionTokens,
  };
  const fields = ["cachedTokens", "uncachedTokens", "cacheCreationTokens", "cacheAccountedPromptTokens", "costUsd", "estimatedCostUsd", "unpricedRequests"] as const;
  for (const field of fields) {
    if (total[field] !== undefined || usage[field] !== undefined) {
      combined[field] = (total[field] ?? 0) + (usage[field] ?? 0);
    }
  }
  return combined;
}

/** Spend shared by a parent run and every subagent it spawns, so --max-cost covers delegated calls too. */
export interface CostLedger {
  readonly maxCostUsd?: number;
  readonly spendUsd: number;
  /** Requests whose cost could not be determined; they add nothing to spendUsd. */
  readonly unpricedRequests: number;
  record(usage: Usage): void;
  exceeded(): boolean;
}

export function createCostLedger(maxCostUsd?: number): CostLedger {
  let spendUsd = 0;
  let unpricedRequests = 0;
  return {
    maxCostUsd,
    get spendUsd() {
      return spendUsd;
    },
    get unpricedRequests() {
      return unpricedRequests;
    },
    record(usage: Usage) {
      if (usage.costUsd !== undefined) spendUsd += usage.costUsd;
      else unpricedRequests += usage.unpricedRequests ?? 1;
    },
    exceeded() {
      return maxCostUsd !== undefined && spendUsd > maxCostUsd;
    },
  };
}

export interface ProviderResponse {
  content: string;
  toolCalls: ToolCall[];
  usage?: Usage;
  /** Provider finish reason ("stop" | "tool_calls" | "length" | ...), when reported. Absent = unknown. */
  finishReason?: string;
  model?: string;
  thinking?: { requested: ThinkingLevel; sent: ThinkingLevel | "unsupported" | "rejected" };
}

export interface RequestMetrics {
  model: string;
  pending?: boolean;
  promptTokens?: number;
  estimated?: boolean;
  cachedTokens?: number;
  cacheCreationTokens?: number;
  thinking?: ProviderResponse["thinking"];
}

export interface ModelInfo {
  id: string;
  name?: string;
  contextLength?: number;
  pricing?: Pricing;
}

export function readContextWindow(...values: unknown[]): number | undefined {
  for (const value of values) {
    const tokens = typeof value === "string" ? Number(value) : value;
    if (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0) return tokens;
  }
}

/** A model backend. The loop only depends on this interface, so tests can fake it. */
export interface Provider {
  stream(
    model: string,
    messages: ProviderMessage[],
    tools: ToolDefinition[],
    onText: (delta: string) => void,
    signal?: AbortSignal,
  ): Promise<ProviderResponse>;
  /** Pin sampling temperature for subsequent calls (small-model profiles); no-op if unsupported. */
  setTemperature?(temperature: number): void;
  /** Best-effort per-token pricing for cost estimates; undefined = unknown. */
  getPricing?(model: string): Promise<Pricing | undefined>;
  /** List models available from this backend (for provider/model pickers). */
  listModels?(signal?: AbortSignal): Promise<ModelInfo[]>;
  /** Set the reasoning/thinking effort for subsequent calls (no-op if unsupported). */
  setThinkingLevel?(level: ThinkingLevel): void;
}

export type PermissionRequest = {
  toolName: string;
  callId?: string;
  signal?: AbortSignal;
  args: Record<string, unknown>;
  /** Human-readable preview (e.g. a diff) shown before the prompt. */
  preview?: string;
  /** Set when a subagent (not the main agent) is asking. */
  subagent?: { id: string; type: string };
};

export type PermissionDecision = boolean | { deniedReason: string };
export type PermissionFn = (req: PermissionRequest) => Promise<PermissionDecision>;

export interface AskQuestionRequest {
  question: string;
  options?: string[];
  optionsOnly?: boolean;
}

/** Asks the user a clarifying question and resolves with their answer (null = dismissed). */
export type AskQuestionFn = (req: AskQuestionRequest) => Promise<string | null>;
