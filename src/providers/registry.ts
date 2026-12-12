import { OpenAICompatibleProvider } from "../agent/provider.js";
import { ChatGPTResponsesProvider, CHATGPT_STATIC_MODELS } from "../agent/chatgptProvider.js";
import { isSignedInWithChatGPT } from "../config/chatgptAuth.js";
import type { Provider } from "../agent/types.js";
import { DEFAULT_MODEL } from "../config/constants.js";
import { getStoredApiKey } from "../config/credentials.js";
import { ENV_KEYS, getApiKey, readEnv } from "../config/env.js";
import type { ReasoningStyle } from "../thinking.js";

export interface ProviderDef {
  id: string;
  label: string;
  baseUrl: string;
  /** Env var holding the API key, if any. */
  envKey?: string;
  requiresKey: boolean;
  title?: boolean;
  /** Only list models serving `/chat/completions` (some providers gate models to other routes). */
  chatCompletionsOnly?: boolean;
  /** How this backend accepts a thinking level. Undefined = unsupported (nothing sent). */
  reasoningStyle?: ReasoningStyle;
  defaultModel?: string;
  /** Fallback model ids shown when the live `/models` fetch fails. */
  staticModels: string[];
  /** Uses Sign in with ChatGPT OAuth plan tokens instead of an API key. */
  usesChatGPTAuth?: boolean;
}

export interface ProviderStatus {
  def: ProviderDef;
  configured: boolean;
}

export const PROVIDER_CATALOG: ProviderDef[] = [
  {
    id: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    envKey: "OPENROUTER_API_KEY",
    requiresKey: true,
    title: true,
    reasoningStyle: "openrouter",
    defaultModel: DEFAULT_MODEL,
    staticModels: ["openai/gpt-4o-mini", "openrouter/free", "anthropic/claude-3.5-sonnet"],
  },
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    envKey: "OPENAI_API_KEY",
    requiresKey: true,
    reasoningStyle: "effort",
    defaultModel: "gpt-4o-mini",
    staticModels: ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini"],
  },
  {
    id: "chatgpt",
    label: "ChatGPT (Plus plan)",
    baseUrl: "https://api.openai.com/v1",
    requiresKey: false,
    usesChatGPTAuth: true,
    reasoningStyle: "effort",
    defaultModel: "gpt-5.5",
    staticModels: [...CHATGPT_STATIC_MODELS],
  },
  {
    // Command Code Provider API (OpenAI-compatible). Claude models there are
    // /messages-only, so the live list is filtered to chat-capable models.
    id: "commandcode",
    label: "Command Code",
    baseUrl: "https://api.commandcode.ai/provider/v1",
    envKey: "CMD_API_KEY",
    requiresKey: true,
    chatCompletionsOnly: true,
    reasoningStyle: "effort",
    defaultModel: "deepseek/deepseek-v4-flash",
    staticModels: ["deepseek/deepseek-v4-flash", "gpt-5.5", "moonshotai/Kimi-K2.7-Code"],
  },
  {
    id: "groq",
    label: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    envKey: "GROQ_API_KEY",
    requiresKey: true,
    reasoningStyle: "effort",
    defaultModel: "llama-3.3-70b-versatile",
    staticModels: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"],
  },
  {
    id: "together",
    label: "Together",
    baseUrl: "https://api.together.xyz/v1",
    envKey: "TOGETHER_API_KEY",
    requiresKey: true,
    reasoningStyle: "effort",
    staticModels: ["meta-llama/Llama-3.3-70B-Instruct-Turbo", "Qwen/Qwen2.5-72B-Instruct-Turbo"],
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    envKey: "DEEPSEEK_API_KEY",
    requiresKey: true,
    reasoningStyle: "effort",
    defaultModel: "deepseek-chat",
    staticModels: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    id: "mistral",
    label: "Mistral",
    baseUrl: "https://api.mistral.ai/v1",
    envKey: "MISTRAL_API_KEY",
    requiresKey: true,
    staticModels: ["mistral-large-latest", "mistral-medium-latest"],
  },
  {
    id: "ollama",
    label: "Ollama (local)",
    baseUrl: "http://localhost:11434/v1",
    requiresKey: false,
    staticModels: [],
  },
  {
    id: "lmstudio",
    label: "LM Studio (local)",
    baseUrl: "http://localhost:1234/v1",
    requiresKey: false,
    staticModels: [],
  },
];

function customDef(env: NodeJS.ProcessEnv): ProviderDef {
  return {
    id: "custom",
    label: "Custom (OpenAI-compatible)",
    baseUrl: readEnv(env).baseUrl ?? "",
    envKey: ENV_KEYS.customApiKey,
    requiresKey: false,
    staticModels: [],
  };
}

export function listProviderDefs(env: NodeJS.ProcessEnv = process.env): ProviderDef[] {
  return [...PROVIDER_CATALOG, ...(readEnv(env).baseUrl ? [customDef(env)] : [])];
}

const PROVIDER_ALIASES: Record<string, string> = { "command-code": "commandcode", "chat-gpt": "chatgpt", "chatgpt-plus": "chatgpt" };

export function getProviderDef(id: string, env: NodeJS.ProcessEnv = process.env): ProviderDef | undefined {
  const found = PROVIDER_CATALOG.find((d) => d.id === (PROVIDER_ALIASES[id] ?? id));
  if (found) return found;
  if (id === "custom" && readEnv(env).baseUrl) return customDef(env);
  return undefined;
}

/** Env key wins, then the key saved via the TUI (`~/.bigo/credentials.json`). */
export function getEffectiveApiKey(def: ProviderDef, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = def.id === "custom" ? readEnv(env).customApiKey : getApiKey(def.envKey, env);
  return fromEnv ?? getStoredApiKey(def.id, env);
}

export function isConfigured(def: ProviderDef, env: NodeJS.ProcessEnv = process.env): boolean {
  if (def.usesChatGPTAuth) return isSignedInWithChatGPT(env);
  return !def.requiresKey || Boolean(getEffectiveApiKey(def, env));
}

export function listProviderStatuses(env: NodeJS.ProcessEnv = process.env): ProviderStatus[] {
  return listProviderDefs(env).map((def) => ({ def, configured: isConfigured(def, env) }));
}

/** Explicit provider env (`BIGO_PROVIDER`/`AI_HARNESS_PROVIDER`) wins, else first keyed, else openrouter. */
export function pickDefaultProviderId(env: NodeJS.ProcessEnv = process.env): string {
  const wanted = readEnv(env).providerId;
  if (wanted && getProviderDef(wanted, env)) return wanted;
  const statuses = listProviderStatuses(env);
  return (
    statuses.find((s) => s.configured && (s.def.requiresKey || s.def.id === "custom" || s.def.usesChatGPTAuth))?.def.id ??
    "openrouter"
  );
}

export interface CreateProviderOptions {
  fetchFn?: typeof fetch;
  fallbackModel?: string;
  timeoutMs?: number;
  maxRetries?: number;
  /** Explicit `prompt_cache_key` for all requests; `false` disables it. Defaults to `BIGO_PROMPT_CACHE_KEY`, else derived per request. */
  promptCacheKey?: string | false;
}

function envPromptCacheKey(env: NodeJS.ProcessEnv): string | false | undefined {
  const value = readEnv(env).promptCacheKey;
  if (value === undefined) return undefined;
  return ["0", "false", "off", "no"].includes(value.toLowerCase()) ? false : value;
}

export function createProvider(idOrDef: string, opts: CreateProviderOptions = {}): Provider {
  const def = typeof idOrDef === "string" ? getProviderDef(idOrDef) : idOrDef;
  if (!def) {
    throw new Error(
      `Unknown provider: ${idOrDef}. Available: ${listProviderDefs().map((d) => d.id).join(", ")}`,
    );
  }
  if (def.usesChatGPTAuth) {
    return new ChatGPTResponsesProvider({
      fetchFn: opts.fetchFn,
      baseUrl: def.baseUrl,
      timeoutMs: opts.timeoutMs,
      maxRetries: opts.maxRetries,
    });
  }
  const apiKey = getEffectiveApiKey(def);
  return new OpenAICompatibleProvider(apiKey, {
    fetchFn: opts.fetchFn,
    baseUrl: def.baseUrl,
    name: def.label,
    title: def.title,
    cachePrompt: def.id === "openrouter",
    reportStreamUsage: def.id === "openai",
    promptCacheKey: opts.promptCacheKey ?? envPromptCacheKey(process.env),
    fallbackModel: opts.fallbackModel,
    chatCompletionsOnly: def.chatCompletionsOnly,
    reasoningStyle: def.reasoningStyle ?? "none",
    timeoutMs: opts.timeoutMs,
    maxRetries: opts.maxRetries,
  });
}
