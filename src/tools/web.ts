import { z } from "zod";
import {
  APP_NAME,
  BIN_NAME,
  DEFAULT_WEB_FETCH_MAX_CHARS,
  DEFAULT_WEB_SEARCH_RESULTS,
  EXA_API_URL,
  EXA_CONTENTS_URL,
  EXA_MCP_URL,
  MAX_WEB_FETCH_CHARS_REQUEST,
  MAX_WEB_FETCH_URLS,
  MAX_WEB_SEARCH_RESULTS,
  WEB_FETCH_TIMEOUT_MS,
  WEB_SEARCH_TIMEOUT_MS,
} from "../config/constants.js";
import { readEnv } from "../config/env.js";
import { truncate } from "../util.js";
import type { ToolSpec } from "./registry.js";

const webSearchSchema = z.object({
  query: z.string().min(1),
  numResults: z.number().int().positive().max(MAX_WEB_SEARCH_RESULTS).optional(),
  type: z.enum(["auto", "fast", "deep-lite", "deep"]).optional(),
});

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string | URL,
  init: RequestInit,
  external?: AbortSignal,
  timeoutMs: number = WEB_SEARCH_TIMEOUT_MS,
): Promise<Response> {
  if (external?.aborted) throw new Error("Aborted");
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  external?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", onAbort);
  }
}

// ----- Exa REST (API key; free Starter credits) ------------------------------

interface ExaResult {
  title?: string;
  url: string;
  publishedDate?: string;
  author?: string;
  highlights?: string[];
  text?: string;
}

function formatResults(results: ExaResult[]): string {
  if (!results.length) return "(no results)";
  return results
    .map((r, i) => {
      const snippet = r.highlights?.length ? r.highlights.join("\n...\n") : (r.text ?? "").slice(0, 1000);
      const meta = [r.publishedDate, r.author].filter(Boolean).join(" · ");
      return `${i + 1}. ${r.title ?? r.url}\n${r.url}${meta ? ` (${meta})` : ""}${snippet ? `\n${snippet}` : ""}`;
    })
    .join("\n\n");
}

async function searchViaRest(
  query: string,
  numResults: number,
  type: string,
  apiKey: string,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetchWithTimeout(
    fetchFn,
    EXA_API_URL,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, type, numResults, contents: { highlights: true } }),
    },
    signal,
  );
  if (!res.ok) {
    throw new Error(`Exa search failed (${res.status}): ${(await res.text()).slice(0, 500)}`);
  }
  const json = (await res.json()) as { results?: ExaResult[] };
  return formatResults(json.results ?? []);
}

// ----- Exa keyless MCP free tier (no API key) --------------------------------

type JsonRpcResponse = {
  id?: number | string;
  result?: { content?: { type?: string; text?: string }[]; isError?: boolean; [k: string]: unknown };
  error?: { message?: string };
};

function parseRpcBody(text: string, wantId: number): JsonRpcResponse | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      return JSON.parse(trimmed) as JsonRpcResponse;
    } catch {
      return null;
    }
  }
  let first: JsonRpcResponse | null = null;
  for (const line of trimmed.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      const parsed = JSON.parse(line.slice(5).trim()) as JsonRpcResponse;
      if (parsed.id === wantId) return parsed;
      first ??= parsed;
    } catch {
      // skip non-JSON SSE lines
    }
  }
  return first;
}

async function mcpRpc(
  fetchFn: typeof fetch,
  payload: Record<string, unknown>,
  sessionId: string | undefined,
  signal?: AbortSignal,
  timeoutMs: number = WEB_SEARCH_TIMEOUT_MS,
): Promise<{ json: JsonRpcResponse | null; sessionId?: string }> {
  const res = await fetchWithTimeout(
    fetchFn,
    EXA_MCP_URL,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": `${BIN_NAME} (${APP_NAME} web_search)`,
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
      },
      body: JSON.stringify(payload),
    },
    signal,
    timeoutMs,
  );
  const nextSession = res.headers.get("mcp-session-id") ?? sessionId;
  if (!res.ok) {
    throw new Error(`Exa MCP request failed (${res.status}): ${(await res.text()).slice(0, 500)}`);
  }
  const wantId = typeof payload.id === "number" ? payload.id : -1;
  return { json: parseRpcBody(await res.text(), wantId), sessionId: nextSession };
}

async function searchViaMcpFree(
  query: string,
  numResults: number,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  const init = await mcpRpc(
    fetchFn,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: BIN_NAME, version: "1.0" },
      },
    },
    undefined,
    signal,
  );
  if (init.json?.error) throw new Error(`Exa MCP initialize failed: ${init.json.error.message ?? "unknown error"}`);
  const sessionId = init.sessionId;

  await mcpRpc(fetchFn, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionId, signal).catch(
    () => ({ json: null }),
  );

  const call = await mcpRpc(
    fetchFn,
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "web_search_exa", arguments: { query, numResults } },
    },
    sessionId,
    signal,
  );
  if (call.json?.error) throw new Error(`Exa search failed: ${call.json.error.message ?? "unknown error"}`);
  const text = (call.json?.result?.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string)
    .join("\n");
  if (!text) throw new Error("Exa MCP returned no search results");
  if (call.json?.result?.isError) throw new Error(text.slice(0, 500));
  return text;
}

// ----- web_fetch (read full page content by URL) -------------------

function isPublicHttpUrl(raw: string): { ok: true; url: URL } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: `Invalid URL: ${raw}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: `Unsupported URL scheme (http/https only): ${raw}` };
  }
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.startsWith("127.") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.startsWith("169.254.") ||
    host.startsWith("198.18.") ||
    host.startsWith("198.19.")
  ) {
    return { ok: false, error: `Refusing to fetch non-public/local URL: ${raw}` };
  }
  return { ok: true, url };
}

async function fetchPageText(url: URL, external?: AbortSignal): Promise<string> {
  if (external?.aborted) throw new Error("Aborted");
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  external?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), WEB_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": `${BIN_NAME} (${APP_NAME} web_fetch)` },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    const raw = await res.text();
    if (type.includes("html") || /^\s*</.test(raw)) return htmlToText(raw);
    return raw;
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", onAbort);
  }
}

function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer|main|blockquote)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/[ \t]+/g, " ")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
  );
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&rsquo;|&lsquo;/gi, "'")
    .replace(/&ldquo;|&rdquo;/gi, '"')
    .replace(/&hellip;/gi, "…")
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "–");
}

function formatFetched(pages: { url: string; title?: string; text: string }[]): string {
  if (!pages.length) return "(no content fetched)";
  return pages
    .map((p) => `# ${p.title ?? p.url}\nURL: ${p.url}\n\n${p.text.trim()}`)
    .join("\n\n---\n\n");
}

async function fetchViaRest(
  urls: string[],
  maxCharsPerUrl: number,
  apiKey: string,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetchWithTimeout(
    fetchFn,
    EXA_CONTENTS_URL,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ urls, text: { maxCharacters: maxCharsPerUrl } }),
    },
    signal,
    WEB_FETCH_TIMEOUT_MS,
  );
  if (!res.ok) {
    throw new Error(`Exa fetch failed (${res.status}): ${(await res.text()).slice(0, 500)}`);
  }
  const json = (await res.json()) as { results?: ExaResult[]; failures?: { url: string; error?: string }[] };
  const pages = (json.results ?? []).map((r) => ({ url: r.url, title: r.title, text: r.text ?? "" }));
  const failures = (json.failures ?? []).map((f) => `Error fetching ${f.url}: ${f.error ?? "unknown error"}`);
  return formatFetched(pages) + (failures.length ? (pages.length ? "\n\n" : "") + failures.join("\n") : "");
}

async function fetchViaMcpFree(
  urls: string[],
  maxCharsPerUrl: number,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  const init = await mcpRpc(
    fetchFn,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: BIN_NAME, version: "1.0.0" },
      },
    },
    undefined,
    signal,
    WEB_FETCH_TIMEOUT_MS,
  );
  const sessionId = init.sessionId;
  await mcpRpc(fetchFn, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionId, signal, WEB_FETCH_TIMEOUT_MS).catch(
    () => ({ json: null }),
  );

  const call = await mcpRpc(
    fetchFn,
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "web_fetch_exa", arguments: { urls, maxCharacters: maxCharsPerUrl } },
    },
    sessionId,
    signal,
    WEB_FETCH_TIMEOUT_MS,
  );
  if (call.json?.error) throw new Error(`Exa fetch failed: ${call.json.error.message ?? "unknown error"}`);
  const text = (call.json?.result?.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string)
    .join("\n");
  if (!text) throw new Error("Exa MCP returned no content");
  if (call.json?.result?.isError) throw new Error(text.slice(0, 500));
  return text;
}

const webFetchSchema = z.object({
  url: z.string().min(1),
  maxChars: z.number().int().positive().optional(),
});

export const webFetch: ToolSpec = {
  name: "web_fetch",
  description:
    "Read the full text/markdown content of a page by URL (docs, articles, GitHub pages). Returns cleaned text with a title/URL header. Fetches up to 5 URLs at once in parallel; maxChars caps the returned content per URL (default 20,000). Public http(s) URLs only — local/private addresses are refused. Uses Exa when EXA_API_KEY is set, otherwise its keyless free tier.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "one URL to fetch (repeat the call for more)" },
      maxChars: { type: "number", description: "max characters of content per URL, default 20000" },
    },
    required: ["url"],
  },
  schema: webFetchSchema,
  requiresPermission: false,
  parallelSafe: true,
  async execute(raw, ctx) {
    const args = webFetchSchema.parse(raw);
    const check = isPublicHttpUrl(args.url);
    if (!check.ok) throw new Error(check.error);
    const maxChars = Math.min(args.maxChars ?? DEFAULT_WEB_FETCH_MAX_CHARS, MAX_WEB_FETCH_CHARS_REQUEST);
    const { fetchFn = fetch, signal } = ctx;
    const base = readEnv().exaApiKey;
    if (base) return truncate(await fetchViaRest([args.url], maxChars, base, fetchFn, signal));
    try {
      return truncate(await fetchViaMcpFree([args.url], maxChars, fetchFn, signal));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Keyless tier can be flaky/rate-limited; fall back to a direct fetch.
      if (/Aborted/i.test(msg)) throw err;
      try {
        const text = await fetchPageText(check.url, signal);
        if (!text.trim()) throw new Error("direct fetch returned no text content");
        return truncate(formatFetched([{ url: args.url, text }]));
      } catch {
        throw err;
      }
    }
  },
};

// ----- the tool ---------------------------------------------------------------

export const webSearch: ToolSpec = {
  name: "web_search",
  description:
    "Search the web via Exa for current/external facts (docs, news). Returns ranked titles, URLs and excerpts — cite the URLs. Don't use for codebase questions; use grep/read_file for those. Uses EXA_API_KEY if set, else Exa's keyless free tier.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "natural-language search query describing the ideal page" },
      numResults: { type: "number", description: `max results, default ${DEFAULT_WEB_SEARCH_RESULTS}` },
      type: {
        type: "string",
        description: "search mode (REST only): auto, fast, deep-lite, deep",
        enum: ["auto", "fast", "deep-lite", "deep"],
      },
    },
    required: ["query"],
  },
  schema: webSearchSchema,
  requiresPermission: false,
  parallelSafe: true,
  async execute(raw, ctx) {
    const args = webSearchSchema.parse(raw);
    const numResults = args.numResults ?? DEFAULT_WEB_SEARCH_RESULTS;
    const fetchFn = ctx.fetchFn ?? fetch;
    const apiKey = readEnv().exaApiKey;

    const body = apiKey
      ? await searchViaRest(args.query, numResults, args.type ?? "auto", apiKey, fetchFn, ctx.signal)
      : await searchViaMcpFree(args.query, numResults, fetchFn, ctx.signal);

    const source = apiKey ? "Exa" : "Exa free tier (keyless MCP)";
    return truncate(`Web search results for "${args.query}" via ${source}:\n\n${body}`);
  },
};
