import fs from "node:fs";
import path from "node:path";
import { resolveHarnessHome } from "./env.js";

/** Provider-id → API key, stored in ~/.bigo/credentials.json (0600). Env vars take precedence. */
export type Credentials = Record<string, string>;

export function credentialsFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveHarnessHome(env), "credentials.json");
}

export function loadCredentials(env: NodeJS.ProcessEnv = process.env): Credentials {
  try {
    const raw = JSON.parse(fs.readFileSync(credentialsFile(env), "utf8")) as Record<string, unknown>;
    const out: Credentials = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string" && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function getStoredApiKey(providerId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return loadCredentials(env)[providerId] || undefined;
}

export function saveCredential(providerId: string, apiKey: string, env: NodeJS.ProcessEnv = process.env): void {
  const key = apiKey.trim();
  if (!key) return;
  const file = credentialsFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const merged = { ...loadCredentials(env), [providerId]: key };
  fs.writeFileSync(file, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // best effort (e.g. unusual filesystems)
  }
}
