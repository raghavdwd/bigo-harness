import fs from "node:fs";
import path from "node:path";
import { LEGACY_SESSION_DIR_NAME, SESSION_DIR_NAME } from "./constants.js";

/** Environment variable names read by the app. `AI_HARNESS_*` are legacy aliases. */
export const ENV_KEYS = {
  openRouterApiKey: "OPENROUTER_API_KEY",
  exaApiKey: "EXA_API_KEY",
  defaultModel: "BIGO_MODEL",
  fallbackModel: "BIGO_FALLBACK_MODEL",
  providerId: "BIGO_PROVIDER",
  baseUrl: "BIGO_BASE_URL",
  customApiKey: "BIGO_API_KEY",
  harnessHome: "BIGO_HOME",
  instructions: "BIGO_INSTRUCTIONS",
  theme: "BIGO_THEME",
  thinkingLevel: "BIGO_THINKING",
  permissionMode: "BIGO_PERMISSION_MODE",
  altScreen: "BIGO_ALT_SCREEN",
  suggestions: "BIGO_SUGGESTIONS",
  learning: "BIGO_LEARNING",
  promptCacheKey: "BIGO_PROMPT_CACHE_KEY",
  mcp: "BIGO_MCP",
  home: "HOME",
  noColor: "NO_COLOR",
  legacy: {
    defaultModel: "AI_HARNESS_MODEL",
    fallbackModel: "AI_HARNESS_FALLBACK_MODEL",
    providerId: "AI_HARNESS_PROVIDER",
    baseUrl: "AI_HARNESS_BASE_URL",
    customApiKey: "AI_HARNESS_API_KEY",
    harnessHome: "AI_HARNESS_HOME",
    instructions: "AI_HARNESS_INSTRUCTIONS",
    theme: "AI_HARNESS_THEME",
    thinkingLevel: "AI_HARNESS_THINKING",
    permissionMode: "AI_HARNESS_PERMISSION_MODE",
    altScreen: "AI_HARNESS_ALT_SCREEN",
    suggestions: "AI_HARNESS_SUGGESTIONS",
    learning: "AI_HARNESS_LEARNING",
    promptCacheKey: "AI_HARNESS_PROMPT_CACHE_KEY",
    mcp: "AI_HARNESS_MCP",
  },
} as const;

function pick(env: NodeJS.ProcessEnv, ...keys: string[]): string | undefined {
  for (const k of keys) {
    if (env[k]) return env[k];
  }
  return undefined;
}

/** Read one env value by name (provider keys are dynamic), empty treated as unset. */
export function getEnvValue(key: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[key] || undefined;
}

/** Read a provider API key by its DYNAMIC env var name, via the central env reader. */
export function getApiKey(envKey: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return envKey ? getEnvValue(envKey, env) : undefined;
}

/** Keys stripped from shell-tool environments so secrets never leak into commands. */
export const SECRET_ENV_KEYS = [
  "OPENROUTER_API_KEY",
  "EXA_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "BIGO_API_KEY",
  "AI_HARNESS_API_KEY",
  "CMD_API_KEY",
  "COMMAND_CODE_API_KEY",
] as const;

export interface AppEnv {
  openRouterApiKey?: string;
  exaApiKey?: string;
  defaultModel?: string;
  fallbackModel?: string;
  providerId?: string;
  baseUrl?: string;
  customApiKey?: string;
  instructions?: string;
  theme?: string;
  thinkingLevel?: string;
  permissionMode?: string;
  altScreen?: string;
  suggestions?: string;
  learning?: string;
  promptCacheKey?: string;
  mcp?: string;
  harnessHome?: string;
  home?: string;
  noColor: boolean;
}

/** Read config from an env map (defaults to `process.env`, evaluated at call time). */
export function readEnv(env: NodeJS.ProcessEnv = process.env): AppEnv {
  const legacy = ENV_KEYS.legacy;
  return {
    openRouterApiKey: env[ENV_KEYS.openRouterApiKey] || undefined,
    exaApiKey: env[ENV_KEYS.exaApiKey] || undefined,
    defaultModel: pick(env, ENV_KEYS.defaultModel, legacy.defaultModel),
    fallbackModel: pick(env, ENV_KEYS.fallbackModel, legacy.fallbackModel),
    providerId: pick(env, ENV_KEYS.providerId, legacy.providerId),
    baseUrl: pick(env, ENV_KEYS.baseUrl, legacy.baseUrl),
    customApiKey: pick(env, ENV_KEYS.customApiKey, legacy.customApiKey),
    instructions: pick(env, ENV_KEYS.instructions, legacy.instructions),
    theme: pick(env, ENV_KEYS.theme, legacy.theme),
    thinkingLevel: pick(env, ENV_KEYS.thinkingLevel, legacy.thinkingLevel),
    permissionMode: pick(env, ENV_KEYS.permissionMode, legacy.permissionMode),
    altScreen: pick(env, ENV_KEYS.altScreen, legacy.altScreen),
    suggestions: pick(env, ENV_KEYS.suggestions, legacy.suggestions),
    learning: pick(env, ENV_KEYS.learning, legacy.learning),
    promptCacheKey: pick(env, ENV_KEYS.promptCacheKey, legacy.promptCacheKey),
    mcp: pick(env, ENV_KEYS.mcp, legacy.mcp),
    harnessHome: pick(env, ENV_KEYS.harnessHome, legacy.harnessHome),
    home: env[ENV_KEYS.home] || undefined,
    noColor: env[ENV_KEYS.noColor] !== undefined,
  };
}

/** State dir: `$BIGO_HOME`/`$AI_HARNESS_HOME`, else `~/.bigo` (falling back to a populated legacy `~/.ai-harness`). */
export function resolveHarnessHome(env: NodeJS.ProcessEnv = process.env): string {
  const cfg = readEnv(env);
  if (cfg.harnessHome) return cfg.harnessHome;
  const home = cfg.home ?? ".";
  const fresh = path.join(home, SESSION_DIR_NAME);
  const legacy = path.join(home, LEGACY_SESSION_DIR_NAME);
  return fs.existsSync(legacy) && !fs.existsSync(fresh) ? legacy : fresh;
}
