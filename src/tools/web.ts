import { z } from "zod";
import {
  APP_NAME,
  BIN_NAME,
  DEFAULT_WEB_SEARCH_RESULTS,
  EXA_API_URL,
  EXA_MCP_URL,
  MAX_WEB_SEARCH_RESULTS,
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
  url: string,
  init: RequestInit,
  external?: AbortSignal,
): Promise<Response> {
  if (external?.aborted) throw new Error("Aborted");
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  external?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), WEB_SEARCH_TIMEOUT_MS);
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

// ----- the tool ---------------------------------------------------------------

export const webSearch: ToolSpec = {
  name: "web_search",
  description:
    "Search the web via Exa for current or external information (docs, news, facts you are unsure of). Returns ranked results with titles, URLs and highlighted excerpts. Optional EXA_API_KEY uses the REST API; without a key it uses Exa's keyless free MCP tier. Cite URLs from the results in your answer.",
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
