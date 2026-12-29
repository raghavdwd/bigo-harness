import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveHarnessHome } from "../config/env.js";

export interface McpOAuthConfig {
  /** Token endpoint URL; discovered from `discoveryUrl` when omitted. */
  tokenUrl?: string;
  /** OAuth authorization-server metadata URL (RFC 8414 / OpenID discovery). */
  discoveryUrl?: string;
  clientId?: string;
  clientSecret?: string;
  /** Stored refresh token for the refresh_token grant (also persisted after OAuth flows). */
  refreshToken?: string;
  scope?: string;
}

export interface McpServerConfig {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
  /** Per-request timeout in ms (default 30_000). */
  timeoutMs?: number;
  oauth?: McpOAuthConfig;
  source: "global" | "project" | "client";
}

export function expandEnvVars(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, fallback?: string) =>
    env[name] ?? fallback ?? "",
  );
}

function expandRecord(
  record: Record<string, string> | undefined,
  env: NodeJS.ProcessEnv,
): Record<string, string> | undefined {
  if (!record) return undefined;
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, expandEnvVars(String(v), env)]));
}

function parseServersFile(file: string, source: "global" | "project", env: NodeJS.ProcessEnv, errors: string[]): McpServerConfig[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    errors.push(`${file}: invalid JSON (${(err as Error).message})`);
    return [];
  }
  const servers = (parsed as { mcpServers?: Record<string, Record<string, unknown>> })?.mcpServers;
  if (!servers || typeof servers !== "object") {
    errors.push(`${file}: missing "mcpServers" object`);
    return [];
  }
  const out: McpServerConfig[] = [];
  for (const [name, def] of Object.entries(servers)) {
    const d = def as Record<string, unknown>;
    const oauthRaw = (d.oauth ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" ? expandEnvVars(v, env) : undefined);
    out.push({
      name,
      command: str(d.command),
      args: Array.isArray(d.args) ? d.args.map((a) => expandEnvVars(String(a), env)) : undefined,
      env: expandRecord(d.env as Record<string, string> | undefined, env),
      url: str(d.url),
      headers: expandRecord(d.headers as Record<string, string> | undefined, env),
      disabled: d.disabled === true,
      timeoutMs: typeof d.timeoutMs === "number" && d.timeoutMs > 0 ? d.timeoutMs : undefined,
      oauth: {
        tokenUrl: str(oauthRaw.tokenUrl),
        discoveryUrl: str(oauthRaw.discoveryUrl),
        clientId: str(oauthRaw.clientId),
        clientSecret: str(oauthRaw.clientSecret),
        refreshToken: str(oauthRaw.refreshToken),
        scope: str(oauthRaw.scope),
      },
      source,
    });
  }
  return out;
}

/** Merge global + project servers by name (project wins). Project servers need trust approval before they start. */
export function loadMcpServers(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): { servers: McpServerConfig[]; errors: string[] } {
  const errors: string[] = [];
  const byName = new Map<string, McpServerConfig>();
  const globalFile = path.join(resolveHarnessHome(env), "mcp.json");
  for (const s of parseServersFile(globalFile, "global", env, errors)) byName.set(s.name, s);
  for (const file of [path.join(cwd, ".bigo", "mcp.json"), path.join(cwd, ".mcp.json")]) {
    for (const s of parseServersFile(file, "project", env, errors)) byName.set(s.name, s);
  }
  return { servers: [...byName.values()], errors };
}

/** Stable fingerprint of how a server would be launched; approval is per fingerprint. */
export function mcpTrustHash(server: McpServerConfig): string {
  const material = JSON.stringify({
    command: server.command ?? "",
    args: server.args ?? [],
    url: server.url ?? "",
  });
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

interface TrustStore {
  [projectPath: string]: { [serverName: string]: string };
}

export function mcpTrustFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveHarnessHome(env), "mcp-trust.json");
}

function loadTrust(env: NodeJS.ProcessEnv): TrustStore {
  try {
    return JSON.parse(fs.readFileSync(mcpTrustFile(env), "utf8")) as TrustStore;
  } catch {
    return {};
  }
}

export function isMcpServerApproved(server: McpServerConfig, cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (server.source !== "project") return true;
  return loadTrust(env)[path.resolve(cwd)]?.[server.name] === mcpTrustHash(server);
}

export function approveMcpServer(server: McpServerConfig, cwd: string, env: NodeJS.ProcessEnv = process.env): void {
  const trust = loadTrust(env);
  const key = path.resolve(cwd);
  trust[key] = { ...(trust[key] ?? {}), [server.name]: mcpTrustHash(server) };
  const file = mcpTrustFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(trust, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}
