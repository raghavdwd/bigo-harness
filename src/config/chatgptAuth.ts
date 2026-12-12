import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { resolveHarnessHome } from "./env.js";

/** Sign in with ChatGPT (plan-token sharing for open-source clients).
 * Docs: https://developers.openai.com/siwc/token-sharing-open-source */
export const CHATGPT_ISSUER = "https://auth.openai.com";
export const CHATGPT_DISCOVERY_URL = `${CHATGPT_ISSUER}/.well-known/openid-configuration`;
export const CHATGPT_TOKEN_ENDPOINT = `${CHATGPT_ISSUER}/api/accounts/oauth/token`;
export const CHATGPT_AUTHORIZE_ENDPOINT = `${CHATGPT_ISSUER}/api/accounts/authorize`;
export const CHATGPT_RESOURCE = "https://api.openai.com/v1";
export const CHATGPT_DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const CHATGPT_AGENT_NAME = "BigO";
export const CHATGPT_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  "chatgpt.tokens.use.direct",
];
export const CHATGPT_REDIRECT_PORT = 1455;
const REFRESH_SKEW_MS = 60_000;

export interface ChatGPTAuthStore {
  /** Stable per-install host identifier (`urn:uuid:…`), persisted on first use. */
  hostId?: string;
  /** Issued OAuth client id (from first registration); deliverable token exchange uses this. */
  clientId?: string;
  accessToken?: string;
  refreshToken?: string;
  /** Epoch ms when the access token expires. */
  expiresAt?: number;
  email?: string;
  subject?: string;
  scopes?: string;
}

export class ChatGPTAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChatGPTAuthError";
  }
}

export function chatgptAuthFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveHarnessHome(env), "chatgpt-auth.json");
}

export function loadChatGPTAuth(env: NodeJS.ProcessEnv = process.env): ChatGPTAuthStore {
  try {
    const raw = JSON.parse(fs.readFileSync(chatgptAuthFile(env), "utf8")) as Record<string, unknown>;
    const str = (k: string) => (typeof raw[k] === "string" && raw[k] ? (raw[k] as string) : undefined);
    return {
      ...((str("hostId") ?? str("ext_agent_host_id")) ? { hostId: str("hostId") ?? str("ext_agent_host_id") } : {}),
      ...(str("clientId") ? { clientId: str("clientId") } : {}),
      ...(str("accessToken") ? { accessToken: str("accessToken") } : {}),
      ...(str("refreshToken") ? { refreshToken: str("refreshToken") } : {}),
      ...(typeof raw.expiresAt === "number" ? { expiresAt: raw.expiresAt } : {}),
      ...(str("email") ? { email: str("email") } : {}),
      ...(str("subject") ? { subject: str("subject") } : {}),
      ...(str("scopes") ? { scopes: str("scopes") } : {}),
    };
  } catch {
    return {};
  }
}

export function saveChatGPTAuth(store: ChatGPTAuthStore, env: NodeJS.ProcessEnv = process.env): void {
  const file = chatgptAuthFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

/** Persist (and return) the stable host id, generating one on first use. */
export function ensureChatGPTHostId(env: NodeJS.ProcessEnv = process.env): string {
  const store = loadChatGPTAuth(env);
  if (store.hostId?.startsWith("urn:uuid:")) return store.hostId;
  const hostId = `urn:uuid:${crypto.randomUUID()}`;
  saveChatGPTAuth({ ...store, hostId }, env);
  return hostId;
}

/** Drop tokens/identity but keep host + issued client id so re-sign-in reuses the registration. */
export function clearChatGPTTokens(env: NodeJS.ProcessEnv = process.env): void {
  const store = loadChatGPTAuth(env);
  saveChatGPTAuth(
    {
      ...(store.hostId ? { hostId: store.hostId } : {}),
      ...(store.clientId ? { clientId: store.clientId } : {}),
    },
    env,
  );
}

export function isSignedInWithChatGPT(env: NodeJS.ProcessEnv = process.env): boolean {
  const s = loadChatGPTAuth(env);
  return Boolean(s.refreshToken) || Boolean(s.accessToken && s.expiresAt && s.expiresAt > Date.now());
}

interface Discovery {
  authorization_endpoint?: string;
  token_endpoint?: string;
  revocation_endpoint?: string;
  jwks_uri?: string;
}

async function discover(fetchFn: typeof fetch): Promise<Discovery> {
  try {
    const res = await fetchFn(CHATGPT_DISCOVERY_URL);
    if (!res.ok) return {};
    return (await res.json()) as Discovery;
  } catch {
    return {};
  }
}

function base64Url(bytes: Buffer | Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

export function buildChatGPTAuthorizeUrl(opts: {
  clientId: string;
  hostId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  authorizeEndpoint?: string;
}): string {
  const url = new URL(opts.authorizeEndpoint ?? CHATGPT_AUTHORIZE_ENDPOINT);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", opts.clientId);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("scope", CHATGPT_SCOPES.join(" "));
  url.searchParams.set("resource", CHATGPT_RESOURCE);
  url.searchParams.set("code_challenge", opts.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", opts.state);
  url.searchParams.set("nonce", opts.nonce);
  url.searchParams.set("ext_agent_host_id", opts.hostId);
  if (opts.clientId === CHATGPT_DYNAMIC_CLIENT_ID) {
    url.searchParams.set("agent_name_hint", CHATGPT_AGENT_NAME);
  }
  return url.toString();
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  id_token?: string;
  client_id?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

async function postTokenForm(
  fetchFn: typeof fetch,
  tokenEndpoint: string,
  body: URLSearchParams,
): Promise<TokenResponse> {
  const res = await fetchFn(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
  });
  const json = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok || !json.access_token) {
    const detail = json.error_description ?? json.error ?? res.statusText;
    const code = json.error && json.error !== detail ? ` [${json.error}]` : "";
    throw new ChatGPTAuthError(`ChatGPT token request failed (${res.status})${code}: ${detail}`);
  }
  return json;
}

function decodeJwtPart(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
}

/** Verify an RS256 id_token against the issuer JWKS (signature + expiry + issuer). */
export async function verifyChatGPTIdToken(
  idToken: string,
  fetchFn: typeof fetch = fetch,
  opts: { jwksUri?: string; now?: number } = {},
): Promise<Record<string, unknown>> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new ChatGPTAuthError("Malformed ChatGPT id_token");
  const [head, payload, sig] = parts;
  const header = decodeJwtPart(head) as { kid?: string; alg?: string };
  if (header.alg !== "RS256") throw new ChatGPTAuthError(`Unsupported ChatGPT id_token alg: ${header.alg ?? "missing"}`);
  const jwksUri = opts.jwksUri ?? (await discover(fetchFn)).jwks_uri ?? `${CHATGPT_ISSUER}/.well-known/jwks.json`;
  const res = await fetchFn(jwksUri);
  if (!res.ok) throw new ChatGPTAuthError(`Could not fetch ChatGPT JWKS (${res.status})`);
  const jwks = (await res.json()) as { keys?: Array<Record<string, unknown>> };
  const jwk = (jwks.keys ?? []).find((k) => !header.kid || k.kid === header.kid) ?? jwks.keys?.[0];
  if (!jwk) throw new ChatGPTAuthError("ChatGPT JWKS contained no signing key");
  const publicKey = crypto.createPublicKey({ key: jwk as never, format: "jwk" });
  const ok = crypto.verify("sha256", Buffer.from(`${head}.${payload}`), publicKey, Buffer.from(sig, "base64url"));
  if (!ok) throw new ChatGPTAuthError("ChatGPT id_token signature validation failed");
  const claims = decodeJwtPart(payload);
  const exp = typeof claims.exp === "number" ? claims.exp * 1000 : undefined;
  if (!exp || exp <= (opts.now ?? Date.now())) throw new ChatGPTAuthError("ChatGPT id_token is expired");
  if (typeof claims.iss === "string" && claims.iss !== CHATGPT_ISSUER) {
    throw new ChatGPTAuthError(`Unexpected ChatGPT id_token issuer: ${claims.iss}`);
  }
  return claims;
}

function persistTokens(store: ChatGPTAuthStore, tok: TokenResponse, claims?: Record<string, unknown>): ChatGPTAuthStore {
  const next: ChatGPTAuthStore = {
    ...store,
    accessToken: tok.access_token,
    ...(tok.refresh_token ? { refreshToken: tok.refresh_token } : {}),
    ...(tok.expires_in ? { expiresAt: Date.now() + tok.expires_in * 1000 } : {}),
    ...(tok.client_id ? { clientId: tok.client_id } : {}),
    ...(tok.scope ? { scopes: tok.scope } : {}),
    ...(typeof claims?.email === "string" ? { email: claims.email } : {}),
    ...(typeof claims?.sub === "string" ? { subject: claims.sub } : {}),
  };
  return next;
}

export interface ChatGPTLoginOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  /** Called with the browser URL before waiting for the callback (also used to open the browser). */
  onAuthorizeUrl?: (url: string) => void;
  openBrowser?: (url: string) => void;
  redirectPort?: number;
  timeoutMs?: number;
  /** Set false only in tests that do not sign id_tokens. */
  verifyIdToken?: boolean;
}

function defaultOpenBrowser(url: string): void {
  try {
    let command = "xdg-open";
    let args = [url];
    if (process.platform === "darwin") { command = "open"; }
    else if (process.platform === "win32") { command = "cmd"; args = ["/c", "start", "", url]; }
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.unref();
  } catch {
    // User can open the printed URL manually.
  }
}

export async function loginWithChatGPT(opts: ChatGPTLoginOptions = {}): Promise<ChatGPTAuthStore> {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchFn ?? fetch;
  const hostId = ensureChatGPTHostId(env);
  const existing = loadChatGPTAuth(env);
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash("sha256").update(verifier).digest());
  const state = base64Url(crypto.randomBytes(24));
  const nonce = base64Url(crypto.randomBytes(24));

  type Callback = { code: string; clientId?: string };
  let resolveCb!: (v: Callback) => void;
  let rejectCb!: (e: Error) => void;
  const callbackPromise = new Promise<Callback>((resolve, reject) => {
    resolveCb = resolve;
    rejectCb = reject;
  });
  callbackPromise.catch(() => {});

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/auth/callback") {
      res.writeHead(404).end("Not found");
      return;
    }
    const fail = (msg: string) => {
      res.writeHead(400, { "Content-Type": "text/html" }).end(`<p>${msg}. You can close this tab and return to BigO.</p>`);
      rejectCb(new ChatGPTAuthError(msg));
    };
    if (url.searchParams.get("error")) {
      fail(`ChatGPT sign-in was declined: ${url.searchParams.get("error_description") ?? url.searchParams.get("error")}`);
      return;
    }
    if (url.searchParams.get("state") !== state) {
      fail("ChatGPT sign-in failed: state mismatch");
      return;
    }
    const code = url.searchParams.get("code");
    if (!code) {
      fail("ChatGPT sign-in failed: missing authorization code");
      return;
    }
    res
      .writeHead(200, { "Content-Type": "text/html" })
      .end("<p>Signed in with ChatGPT. You can close this tab and return to BigO.</p>");
    resolveCb({ code, clientId: url.searchParams.get("client_id") ?? undefined });
  });

  const port = opts.redirectPort ?? CHATGPT_REDIRECT_PORT;
  await new Promise<void>((resolve, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) =>
      reject(
        err.code === "EADDRINUSE"
          ? new ChatGPTAuthError(`ChatGPT sign-in port ${port} is already in use. Close the other app (or a stuck BigO login) and retry.`)
          : err,
      ),
    );
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const redirectUri = `http://127.0.0.1:${actualPort}/auth/callback`;
  const clientId = existing.clientId ?? CHATGPT_DYNAMIC_CLIENT_ID;

  const timer = setTimeout(() => rejectCb(new ChatGPTAuthError("ChatGPT sign-in timed out waiting for the browser callback")), opts.timeoutMs ?? 5 * 60_000);

  try {
    const authorizeUrl = buildChatGPTAuthorizeUrl({
      clientId,
      hostId,
      redirectUri,
      state,
      nonce,
      codeChallenge: challenge,
    });
    (opts.onAuthorizeUrl ?? opts.openBrowser ?? defaultOpenBrowser)(authorizeUrl);
    const { code, clientId: callbackClientId } = await callbackPromise;
    const issuedClientId = callbackClientId ?? existing.clientId;
    if (!issuedClientId) {
      throw new ChatGPTAuthError("ChatGPT sign-in callback did not return a client_id; cannot exchange the code");
    }
    // Persist registration before exchange so a failed exchange reuses the issued client on retry.
    saveChatGPTAuth({ ...existing, hostId, clientId: issuedClientId }, env);
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: issuedClientId,
      code_verifier: verifier,
      resource: CHATGPT_RESOURCE,
    });
    const tok = await postTokenForm(fetchFn, CHATGPT_TOKEN_ENDPOINT, body);
    let claims: Record<string, unknown> | undefined;
    if (tok.id_token && opts.verifyIdToken !== false) {
      claims = await verifyChatGPTIdToken(tok.id_token, fetchFn);
      if (typeof claims.nonce === "string" && claims.nonce !== nonce) {
        throw new ChatGPTAuthError("ChatGPT id_token nonce mismatch");
      }
    }
    const store = persistTokens({ hostId, clientId: issuedClientId }, tok, claims);
    saveChatGPTAuth(store, env);
    return store;
  } finally {
    clearTimeout(timer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const inflightRefreshes = new Map<string, Promise<string>>();

export async function getChatGPTAccessToken(
  env: NodeJS.ProcessEnv = process.env,
  opts: { fetchFn?: typeof fetch; forceRefresh?: boolean; now?: number } = {},
): Promise<string> {
  const store = loadChatGPTAuth(env);
  const now = opts.now ?? Date.now();
  if (!opts.forceRefresh && store.accessToken && store.expiresAt && store.expiresAt > now + REFRESH_SKEW_MS) {
    return store.accessToken;
  }
  if (!store.refreshToken) {
    throw new ChatGPTAuthError("Not signed in with ChatGPT. Run `bigo --chatgpt-login` to connect your ChatGPT plan.");
  }
  if (!store.clientId) {
    throw new ChatGPTAuthError("ChatGPT sign-in is incomplete (no client_id saved). Run `bigo --chatgpt-login` again.");
  }
  const key = chatgptAuthFile(env);
  const run = async (): Promise<string> => {
    // Another process may have rotated tokens while we waited for the lock slot.
    const fresh = loadChatGPTAuth(env);
    if (!opts.forceRefresh && fresh.accessToken && fresh.expiresAt && fresh.expiresAt > now + REFRESH_SKEW_MS) {
      return fresh.accessToken;
    }
    const refreshToken = fresh.refreshToken ?? store.refreshToken;
    const clientId = fresh.clientId ?? store.clientId;
    if (!refreshToken || !clientId) {
      throw new ChatGPTAuthError("Not signed in with ChatGPT. Run `bigo --chatgpt-login` to connect your ChatGPT plan.");
    }
    const fetchFn = opts.fetchFn ?? fetch;
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
      resource: CHATGPT_RESOURCE,
    });
    let tok: TokenResponse;
    try {
      tok = await postTokenForm(fetchFn, CHATGPT_TOKEN_ENDPOINT, body);
    } catch (err) {
      if (err instanceof ChatGPTAuthError && /invalid_grant|invalid_request/i.test(err.message)) {
        clearChatGPTTokens(env);
        throw new ChatGPTAuthError("ChatGPT sign-in has expired or been revoked. Run `bigo --chatgpt-login` again.");
      }
      throw err;
    }
    const claims = tok.id_token ? await verifyChatGPTIdToken(tok.id_token, fetchFn).catch(() => undefined) : undefined;
    saveChatGPTAuth(persistTokens(loadChatGPTAuth(env), tok, claims), env);
    return tok.access_token as string;
  };
  const existing = inflightRefreshes.get(key);
  if (existing) return existing;
  const promise = run().finally(() => inflightRefreshes.delete(key));
  inflightRefreshes.set(key, promise);
  return promise;
}

export async function logoutFromChatGPT(
  opts: { env?: NodeJS.ProcessEnv; fetchFn?: typeof fetch; sleepFn?: (ms: number) => Promise<void> } = {},
): Promise<{ revoked: boolean }> {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchFn ?? fetch;
  const store = loadChatGPTAuth(env);
  if (!store.refreshToken) {
    clearChatGPTTokens(env);
    return { revoked: false };
  }
  const discovery = await discover(fetchFn);
  const revocationEndpoint = discovery.revocation_endpoint ?? `${CHATGPT_ISSUER}/oauth/revoke`;
  const sleep = opts.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let revoked = false;
  for (let attempt = 0; attempt < 3 && !revoked; attempt++) {
    try {
      const body = new URLSearchParams({
        token: store.refreshToken,
        token_type_hint: "refresh_token",
        ...(store.clientId ? { client_id: store.clientId } : {}),
      });
      const res = await fetchFn(revocationEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
      // Per RFC 7009 an empty 200 is success, including for an already-invalid token.
      revoked = res.ok;
      if (!revoked && res.status < 500) break;
    } catch {
      revoked = false;
    }
    if (!revoked && attempt < 2) await sleep(500 * 2 ** attempt);
  }
  clearChatGPTTokens(env);
  return { revoked };
}
