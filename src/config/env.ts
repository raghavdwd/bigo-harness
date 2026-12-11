import path from "node:path";
import { SESSION_DIR_NAME } from "./constants.js";

/** Environment variable names read by the app. */
export const ENV_KEYS = {
  openRouterApiKey: "OPENROUTER_API_KEY",
  defaultModel: "AI_HARNESS_MODEL",
  fallbackModel: "AI_HARNESS_FALLBACK_MODEL",
  providerId: "AI_HARNESS_PROVIDER",
  baseUrl: "AI_HARNESS_BASE_URL",
  customApiKey: "AI_HARNESS_API_KEY",
  harnessHome: "AI_HARNESS_HOME",
  home: "HOME",
  noColor: "NO_COLOR",
} as const;

/** Read one env value by name (provider keys are dynamic), empty treated as unset. */
export function getEnvValue(key: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[key] || undefined;
}

/** Read a provider API key by its DYNAMIC env var name, via the central env reader. */
export function getApiKey(envKey: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return envKey ? getEnvValue(envKey, env) : undefined;
}

/** Keys stripped from shell-tool environments so secrets never leak into commands. */
export const SECRET_ENV_KEYS = ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"] as const;

export interface AppEnv {
  openRouterApiKey?: string;
  defaultModel?: string;
  fallbackModel?: string;
  providerId?: string;
  baseUrl?: string;
  harnessHome?: string;
  home?: string;
  noColor: boolean;
}

/** Read config from an env map (defaults to `process.env`, evaluated at call time). */
export function readEnv(env: NodeJS.ProcessEnv = process.env): AppEnv {
  return {
    openRouterApiKey: env[ENV_KEYS.openRouterApiKey] || undefined,
    defaultModel: env[ENV_KEYS.defaultModel] || undefined,
    fallbackModel: env[ENV_KEYS.fallbackModel] || undefined,
    providerId: env[ENV_KEYS.providerId] || undefined,
    baseUrl: env[ENV_KEYS.baseUrl] || undefined,
    harnessHome: env[ENV_KEYS.harnessHome] || undefined,
    home: env[ENV_KEYS.home] || undefined,
    noColor: env[ENV_KEYS.noColor] !== undefined,
  };
}

/** Base dir for harness state: `$AI_HARNESS_HOME` or `~/.ai-harness`. */
export function resolveHarnessHome(env: NodeJS.ProcessEnv = process.env): string {
  const cfg = readEnv(env);
  return cfg.harnessHome ?? path.join(cfg.home ?? ".", SESSION_DIR_NAME);
}
