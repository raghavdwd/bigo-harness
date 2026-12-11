import type { ImageAttachment } from "../images.js";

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

export type ProviderMessage = Omit<Message, "images"> & { imageUrls?: string[] };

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
  /** Prompt tokens served from the provider's prefix cache (subset of promptTokens), when reported. */
  cachedTokens?: number;
  /** Prompt tokens written to the provider's cache, when reported (Anthropic-style fields). */
  cacheCreationTokens?: number;
  costUsd?: number;
}

/** Per-token prices, used to estimate cost when the API doesn't report it. */
export interface Pricing {
  promptPerToken: number;
  completionPerToken: number;
  /** Optional cached-input price; estimates bill cached tokens at promptPerToken when absent. */
  cachedPromptPerToken?: number;
}

export function estimateCost(usage: Usage, pricing?: Pricing): number | undefined {
  if (usage.costUsd !== undefined) return usage.costUsd;
  if (!pricing) return undefined;
  const cached = Math.min(usage.cachedTokens ?? 0, usage.promptTokens);
  const uncached = usage.promptTokens - cached;
  return (
    uncached * pricing.promptPerToken +
    cached * (pricing.cachedPromptPerToken ?? pricing.promptPerToken) +
    usage.completionTokens * pricing.completionPerToken
  );
}

export interface ProviderResponse {
  content: string;
  toolCalls: ToolCall[];
  usage?: Usage;
}

export interface ModelInfo {
  id: string;
  name?: string;
  contextLength?: number;
  pricing?: Pricing;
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
  /** Best-effort per-token pricing for cost estimates; undefined = unknown. */
  getPricing?(model: string): Promise<Pricing | undefined>;
  /** List models available from this backend (for provider/model pickers). */
  listModels?(): Promise<ModelInfo[]>;
}

export type PermissionRequest = {
  toolName: string;
  args: Record<string, unknown>;
  /** Human-readable preview (e.g. a diff) shown before the prompt. */
  preview?: string;
  /** Set when a subagent (not the main agent) is asking. */
  subagent?: { id: string; type: string };
};

export type PermissionFn = (req: PermissionRequest) => Promise<boolean>;

export interface AskQuestionRequest {
  question: string;
  options?: string[];
}

/** Asks the user a clarifying question and resolves with their answer (null = dismissed). */
export type AskQuestionFn = (req: AskQuestionRequest) => Promise<string | null>;
