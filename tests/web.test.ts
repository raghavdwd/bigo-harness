import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { webSearch } from "../src/tools/web.js";

let prevKey: string | undefined;

beforeEach(() => {
  prevKey = process.env.EXA_API_KEY;
  delete process.env.EXA_API_KEY;
});
afterEach(() => {
  if (prevKey === undefined) delete process.env.EXA_API_KEY;
  else process.env.EXA_API_KEY = prevKey;
});

type MockCall = { url: string; init: RequestInit };

function sse(payload: unknown, headers: Record<string, string> = {}): Response {
  return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", ...headers },
  });
}

describe("web_search via Exa REST (EXA_API_KEY set)", () => {
  it("posts query/type/highlights with bearer auth and formats results", async () => {
    process.env.EXA_API_KEY = "exa-test-key";
    const calls: MockCall[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Response.json({
        results: [
          { title: "Alpha Docs", url: "https://a.example", publishedDate: "2026-01-01", highlights: ["hl one", "hl two"] },
          { title: "Beta", url: "https://b.example", text: "body text" },
        ],
      });
    }) as unknown as typeof fetch;

    const out = await webSearch.execute(
      { query: "alpha docs", numResults: 2, type: "fast" },
      { cwd: ".", fetchFn },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.exa.ai/search");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer exa-test-key");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      query: "alpha docs",
      type: "fast",
      numResults: 2,
      contents: { highlights: true },
    });
    expect(out).toContain("1. Alpha Docs");
    expect(out).toContain("https://a.example");
    expect(out).toContain("hl one");
    expect(out).toContain("2. Beta");
    expect(out).toContain("body text");
  });

  it("surfaces API errors as tool errors", async () => {
    process.env.EXA_API_KEY = "exa-test-key";
    const fetchFn = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    await expect(
      webSearch.execute({ query: "x" }, { cwd: ".", fetchFn }),
    ).rejects.toThrow(/Exa search failed \(500\)/);
  });
});

describe("web_search via keyless Exa MCP free tier (no key)", () => {
  it("initializes a session and calls web_search_exa", async () => {
    const calls: { method: string; headers: Record<string, string>; body: any }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      calls.push({ method: body.method, headers: init.headers as Record<string, string>, body });
      expect(url).toBe("https://mcp.exa.ai/mcp");
      if (body.method === "initialize") {
        return sse(
          { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05" } },
          { "mcp-session-id": "sess-123" },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response("", { status: 202 });
      }
      if (body.method === "tools/call") {
        return sse({
          jsonrpc: "2.0",
          id: 2,
          result: { content: [{ type: "text", text: "Title: Gamma\nURL: https://g.example\nHighlights:\nfound it" }] },
        });
      }
      throw new Error(`unexpected method ${body.method}`);
    }) as unknown as typeof fetch;

    const out = await webSearch.execute({ query: "gamma thing" }, { cwd: ".", fetchFn });

    expect(calls.map((c) => c.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(calls[1].headers["Mcp-Session-Id"]).toBe("sess-123");
    expect(calls[2].headers["Mcp-Session-Id"]).toBe("sess-123");
    expect(calls[2].headers["User-Agent"]).toContain("bigo");
    expect(calls[2].body.params.name).toBe("web_search_exa");
    expect(calls[2].body.params.arguments.query).toBe("gamma thing");
    expect(out).toContain("Title: Gamma");
    expect(out).toContain("keyless MCP");
  });
});

describe("web_search schema", () => {
  it("caps numResults at the shared maximum", async () => {
    await expect(
      webSearch.execute({ query: "x", numResults: 11 }, { cwd: "." }),
    ).rejects.toThrow();
  });
});
