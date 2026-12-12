import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ChatGPTResponsesProvider,
  PLAN_LIMIT_MESSAGE,
  toResponsesInput,
  toResponsesTools,
} from "../src/agent/chatgptProvider.js";
import {
  buildChatGPTAuthorizeUrl,
  CHATGPT_DYNAMIC_CLIENT_ID,
  CHATGPT_TOKEN_ENDPOINT,
  ensureChatGPTHostId,
  getChatGPTAccessToken,
  isSignedInWithChatGPT,
  loadChatGPTAuth,
  loginWithChatGPT,
  saveChatGPTAuth,
} from "../src/config/chatgptAuth.js";
import { getProviderDef, isConfigured } from "../src/providers/registry.js";

let home: string;
const env = () => ({ BIGO_HOME: home } as NodeJS.ProcessEnv);

afterEach(() => {
  if (home) fs.rmSync(home, { recursive: true, force: true });
});

function freshHome(): NodeJS.ProcessEnv {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-chatgpt-"));
  return env();
}

function sse(events: unknown[]): Response {
  const body = events.map((e) => `event: ${(e as { type?: string }).type ?? "message"}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

describe("ChatGPT authorize URL", () => {
  it("uses dynamic registration, host id, PKCE and plan scopes", () => {
    const url = new URL(buildChatGPTAuthorizeUrl({
      clientId: CHATGPT_DYNAMIC_CLIENT_ID,
      hostId: "urn:uuid:abc",
      redirectUri: "http://127.0.0.1:1455/auth/callback",
      state: "s1",
      nonce: "n1",
      codeChallenge: "c1",
    }));
    expect(url.searchParams.get("client_id")).toBe(CHATGPT_DYNAMIC_CLIENT_ID);
    expect(url.searchParams.get("agent_name_hint")).toBe("BigO");
    expect(url.searchParams.get("ext_agent_host_id")).toBe("urn:uuid:abc");
    expect(url.searchParams.get("scope")).toContain("resource.invoke");
    expect(url.searchParams.get("scope")).toContain("chatgpt.tokens.use.direct");
    expect(url.searchParams.get("resource")).toBe("https://api.openai.com/v1");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("omits the agent hint once a client id is issued", () => {
    const url = new URL(buildChatGPTAuthorizeUrl({
      clientId: "issued-client",
      hostId: "urn:uuid:abc",
      redirectUri: "http://127.0.0.1:1455/auth/callback",
      state: "s1",
      nonce: "n1",
      codeChallenge: "c1",
    }));
    expect(url.searchParams.get("agent_name_hint")).toBeNull();
  });
});

describe("ChatGPT auth store", () => {
  it("persists a stable host id and reports sign-in state", () => {
    const e = freshHome();
    const hostId = ensureChatGPTHostId(e);
    expect(hostId).toMatch(/^urn:uuid:/);
    expect(ensureChatGPTHostId(e)).toBe(hostId);
    expect(isSignedInWithChatGPT(e)).toBe(false);
    saveChatGPTAuth({ hostId, clientId: "c1", refreshToken: "rt", accessToken: "at", expiresAt: Date.now() + 3600_000 }, e);
    expect(isSignedInWithChatGPT(e)).toBe(true);
    expect(loadChatGPTAuth(e).refreshToken).toBe("rt");
  });

  it("refreshes an expired access token and persists rotation", async () => {
    const e = freshHome();
    saveChatGPTAuth({ hostId: "urn:uuid:x", clientId: "c1", refreshToken: "rt1", accessToken: "old", expiresAt: Date.now() - 1000 }, e);
    let seenBody = "";
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      seenBody = String(init?.body ?? "");
      return Response.json({ access_token: "at2", refresh_token: "rt2", expires_in: 3600 });
    }) as typeof fetch;
    await expect(getChatGPTAccessToken(e, { fetchFn })).resolves.toBe("at2");
    expect(seenBody).toContain("grant_type=refresh_token");
    expect(seenBody).toContain("refresh_token=rt1");
    expect(seenBody).toContain("resource=https%3A%2F%2Fapi.openai.com%2Fv1");
    expect(loadChatGPTAuth(e).refreshToken).toBe("rt2");
  });

  it("clears tokens when refresh is rejected with invalid_grant", async () => {
    const e = freshHome();
    saveChatGPTAuth({ hostId: "urn:uuid:x", clientId: "c1", refreshToken: "rt1", expiresAt: 0 }, e);
    const fetchFn = (async () =>
      Response.json({ error: "invalid_grant", error_description: "revoked" }, { status: 400 })) as unknown as typeof fetch;
    await expect(getChatGPTAccessToken(e, { fetchFn })).rejects.toThrow(/expired or been revoked/);
    expect(loadChatGPTAuth(e).refreshToken).toBeUndefined();
    expect(loadChatGPTAuth(e).clientId).toBe("c1");
  });

  it("completes loopback login and stores the issued client id", async () => {
    const e = freshHome();
    let tokenBody = "";
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      tokenBody = String(init?.body ?? "");
      return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600, client_id: "issued-1" });
    }) as unknown as typeof fetch;
    const store = await loginWithChatGPT({
      env: e,
      fetchFn,
      redirectPort: 0,
      verifyIdToken: false,
      onAuthorizeUrl: (url) => {
        const u = new URL(url);
        const cb = new URL(u.searchParams.get("redirect_uri")!);
        cb.searchParams.set("code", "authcode");
        cb.searchParams.set("state", u.searchParams.get("state")!);
        cb.searchParams.set("client_id", "issued-1");
        void fetch(cb.toString());
      },
    });
    expect(store.clientId).toBe("issued-1");
    expect(store.refreshToken).toBe("rt");
    expect(tokenBody).toContain("grant_type=authorization_code");
    expect(tokenBody).toContain("code_verifier=");
    expect(tokenBody).toContain("resource=https%3A%2F%2Fapi.openai.com%2Fv1");
    expect(tokenBody).not.toContain(CHATGPT_TOKEN_ENDPOINT);
  });
});

describe("Responses translation", () => {
  it("maps system prompts, tool calls, tool results and images", () => {
    const { instructions, input } = toResponsesInput([
      { role: "system", content: "Be terse" },
      { role: "user", content: "hi", imageUrls: ["data:image/png;base64,AA"] },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } }] },
      { role: "tool", content: "file body", tool_call_id: "call_1" },
    ]);
    expect(instructions).toBe("Be terse");
    expect(input[0].content).toEqual([
      { type: "input_text", text: "hi" },
      { type: "input_image", image_url: "data:image/png;base64,AA" },
    ]);
    expect(input[1]).toMatchObject({ type: "function_call", call_id: "call_1", name: "read_file" });
    expect(input[2]).toMatchObject({ type: "function_call_output", call_id: "call_1", output: "file body" });
    expect(toResponsesTools([{ type: "function", function: { name: "read_file", description: "r", parameters: { type: "object" } } }])[0])
      .toMatchObject({ type: "function", name: "read_file", strict: false });
  });
});

describe("ChatGPTResponsesProvider", () => {
  it("streams text and function calls, with usage", async () => {
    let auth = "";
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      auth = new Headers(init?.headers).get("authorization") ?? "";
      return sse([
        { type: "response.output_text.delta", delta: "Hel" },
        { type: "response.output_text.delta", delta: "lo" },
        { type: "response.output_item.added", item: { id: "fc1", type: "function_call", call_id: "call_9", name: "read_file", arguments: "" } },
        { type: "response.function_call_arguments.delta", item_id: "fc1", delta: "{\"path\":" },
        { type: "response.function_call_arguments.done", item_id: "fc1", arguments: "{\"path\":\"x\"}" },
        { type: "response.completed", response: { usage: { input_tokens: 12, output_tokens: 3, input_tokens_details: { cached_tokens: 4 } }, output: [] } },
      ]);
    }) as unknown as typeof fetch;
    const provider = new ChatGPTResponsesProvider({ fetchFn, getAccessToken: async () => "tok", maxRetries: 0 });
    const seen: string[] = [];
    const res = await provider.stream("gpt-5.5", [{ role: "user", content: "hi" }], [], (d) => seen.push(d));
    expect(auth).toBe("Bearer tok");
    expect(seen.join("")).toBe("Hello");
    expect(res.content).toBe("Hello");
    expect(res.toolCalls).toEqual([{ id: "call_9", type: "function", function: { name: "read_file", arguments: "{\"path\":\"x\"}" } }]);
    expect(res.usage?.promptTokens).toBe(12);
    expect(res.usage?.cachedTokens).toBe(4);
  });

  it("surfaces the plan-limit error without retrying", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return Response.json({ error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } }, { status: 429 });
    }) as unknown as typeof fetch;
    const provider = new ChatGPTResponsesProvider({ fetchFn, getAccessToken: async () => "tok", sleepFn: async () => {} });
    await expect(provider.stream("gpt-5.5", [{ role: "user", content: "hi" }], [], () => {})).rejects.toThrow(PLAN_LIMIT_MESSAGE);
    expect(calls).toBe(1);
  });

  it("refreshes once on 401 and retries", async () => {
    let calls = 0;
    let refreshed = false;
    const fetchFn = (async () => {
      calls++;
      if (calls === 1) return Response.json({ error: { message: "unauthorized" } }, { status: 401 });
      return sse([
        { type: "response.output_text.delta", delta: "ok" },
        { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 }, output: [] } },
      ]);
    }) as unknown as typeof fetch;
    const provider = new ChatGPTResponsesProvider({
      fetchFn,
      maxRetries: 0,
      getAccessToken: async (o) => { if (o?.forceRefresh) refreshed = true; return "tok"; },
    });
    const res = await provider.stream("gpt-5.5", [{ role: "user", content: "hi" }], [], () => {});
    expect(res.content).toBe("ok");
    expect(refreshed).toBe(true);
    expect(calls).toBe(2);
  });
});

describe("chatgpt provider registration", () => {
  it("is configured only when signed in", () => {
    const e = freshHome();
    const def = getProviderDef("chatgpt", e)!;
    expect(def).toBeTruthy();
    expect(def.usesChatGPTAuth).toBe(true);
    expect(isConfigured(def, e)).toBe(false);
    saveChatGPTAuth({ refreshToken: "rt" }, e);
    expect(isConfigured(def, e)).toBe(true);
  });
});
