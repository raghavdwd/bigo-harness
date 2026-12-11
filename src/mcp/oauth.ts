import fs from "node:fs";
import path from "node:path";
import { resolveHarnessHome } from "../config/env.js";
import type { McpOAuthConfig } from "./config.js";

interface StoredToken {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
}

export function mcpTokensFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveHarnessHome(env), "mcp-tokens.json");
}

function loadStored(env: NodeJS.ProcessEnv, serverName: string): StoredToken {
  try {
    const all = JSON.parse(fs.readFileSync(mcpTokensFile(env), "utf8")) as Record<string, StoredToken>;
    return all[serverName] ?? {};
  } catch {
    return {};
  }
}

function storeToken(env: NodeJS.ProcessEnv, serverName: string, token: StoredToken): void {
  const file = mcpTokensFile(env);
  let all: Record<string, StoredToken> = {};
  try {
    all = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, StoredToken>;
  } catch {
    all = {};
  }
  all[serverName] = token;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

/**
 * OAuth access-token source for HTTP MCP servers.
 * Supports client_credentials and refresh_token grants, with token-endpoint
 * discovery from an explicit discovery URL or a WWW-Authenticate
 * `resource_metadata` pointer (RFC 9728). Interactive authorization-code
 * flows are out of scope: seed config with a refresh token, or use
 * client credentials for service-to-service servers.
 */
export class McpTokenProvider {
  private tokenUrl?: string;
  private resourceMetadataUrl?: string;
  private inflight?: Promise<string | undefined>;

  constructor(
    private serverName: string,
    private oauth: McpOAuthConfig,
    private opts: { env?: NodeJS.ProcessEnv; fetchFn?: typeof fetch } = {},
  ) {}

  private get env(): NodeJS.ProcessEnv {
    return this.opts.env ?? process.env;
  }

  private get fetchFn(): typeof fetch {
    return this.opts.fetchFn ?? fetch;
  }

  /** Called by the HTTP transport when a 401 carries resource_metadata. */
  setResourceMetadataUrl(url: string): void {
    this.resourceMetadataUrl = url;
  }

  invalidate(): void {
    const stored = loadStored(this.env, this.serverName);
    storeToken(this.env, this.serverName, { refreshToken: stored.refreshToken });
  }

  async accessToken(): Promise<string | undefined> {
    const stored = loadStored(this.env, this.serverName);
    if (stored.accessToken && stored.expiresAt && stored.expiresAt > Date.now() + 30_000) {
      return stored.accessToken;
    }
    this.inflight ??= this.fetchToken(stored).finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async discoverTokenUrl(): Promise<string | undefined> {
    if (this.oauth.tokenUrl) return this.oauth.tokenUrl;
    const base = this.oauth.discoveryUrl ?? this.resourceMetadataUrl;
    if (!base) return undefined;
    try {
      // RFC 9728 resource metadata points at authorization_servers; the
      // authorization-server metadata document carries token_endpoint.
      const metaRes = await this.fetchFn(base);
      if (!metaRes.ok) return undefined;
      const meta = (await metaRes.json()) as { authorization_servers?: string[]; token_endpoint?: string };
      if (meta.token_endpoint) return meta.token_endpoint;
      const issuer = meta.authorization_servers?.[0];
      if (!issuer) return undefined;
      for (const suffix of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
        const res = await this.fetchFn(`${issuer.replace(/\/$/, "")}${suffix}`);
        if (!res.ok) continue;
        const doc = (await res.json()) as { token_endpoint?: string };
        if (doc.token_endpoint) return doc.token_endpoint;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  private async fetchToken(stored: StoredToken): Promise<string | undefined> {
    const refreshToken = this.oauth.refreshToken ?? stored.refreshToken;
    const clientId = this.oauth.clientId;
    const clientSecret = this.oauth.clientSecret;
    if (!clientId && !refreshToken) return undefined;
    const tokenUrl = (await this.discoverTokenUrl()) ?? this.tokenUrl;
    if (!tokenUrl) return undefined;
    this.tokenUrl = tokenUrl;

    const body = new URLSearchParams();
    if (refreshToken) {
      body.set("grant_type", "refresh_token");
      body.set("refresh_token", refreshToken);
    } else {
      body.set("grant_type", "client_credentials");
    }
    if (clientId) body.set("client_id", clientId);
    if (clientSecret) body.set("client_secret", clientSecret);
    if (this.oauth.scope) body.set("scope", this.oauth.scope);

    const res = await this.fetchFn(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
    });
    if (!res.ok) return undefined;
    const json = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!json.access_token) return undefined;
    storeToken(this.env, this.serverName, {
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? refreshToken,
      expiresAt: json.expires_in ? Date.now() + json.expires_in * 1000 : undefined,
    });
    return json.access_token;
  }
}
