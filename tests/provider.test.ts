import { describe, expect, it } from "vitest";
import { derivePromptCacheKey, OpenRouterProvider, repairToolArguments, StreamAssembler } from "../src/agent/provider.js";
import { estimateCost, type ToolDefinition } from "../src/agent/types.js";
import { nextThinkingLevel, parseThinkingLevel } from "../src/thinking.js";
import type { ProviderMessage } from "../src/agent/types.js";

describe("repairToolArguments", () => {
  it("repairs fences, trailing commas, literals, quotes, truncation", () => {
    expect(JSON.parse(repairToolArguments('```json\n{"a":1,}\n```'))).toEqual({a:1});
    expect(JSON.parse(repairToolArguments("{'a': True, 'b': None}"))).toEqual({a:true,b:null});
    expect(JSON.parse(repairToolArguments('{"path":"x.txt","content":"hel'))).toEqual({path:"x.txt",content:"hel"});
    expect(repairToolArguments('{"a":2}')).toBe('{"a":2}');
  });
  it("captures finish_reason length", () => {
    const a=new StreamAssembler();
    a.apply({choices:[{delta:{content:"hi"},finish_reason:"length"}]});
    expect(a.build().finishReason).toBe("length");
  });
});

describe("StreamAssembler", () => {
  it("assembles text and fragmented tool calls", () => {
    const a = new StreamAssembler();
    const seen: string[] = [];
    const onText = (d: string) => seen.push(d);

    a.apply({ choices: [{ delta: { content: "Hel" } }] }, onText);
    a.apply({ choices: [{ delta: { content: "lo" } }] }, onText);
    a.apply({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "c1", function: { name: "read_", arguments: "{\"pa" } },
            ],
          },
        },
      ],
    });
    a.apply({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, function: { name: "file", arguments: "th\":\"x\"}" } }],
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });

    const out = a.build();
    expect(out.content).toBe("Hello");
    expect(seen.join("")).toBe("Hello");
    expect(out.toolCalls).toEqual([
      { id: "c1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"x\"}" } },
    ]);
    expect(out.usage).toEqual({ promptTokens: 10, completionTokens: 5 });
  });

  it("parses cached-token fields across provider shapes", () => {
    const openaiStyle = new StreamAssembler();
    openaiStyle.apply({
      choices: [],
      usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 380 } },
    });
    expect(openaiStyle.build().usage).toEqual({
      promptTokens: 1000,
      completionTokens: 50,
      cachedTokens: 380,
      uncachedTokens: 620,
      cacheAccountedPromptTokens: 1000,
    });

    const deepseekStyle = new StreamAssembler();
    deepseekStyle.apply({
      choices: [],
      usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 900, prompt_cache_miss_tokens: 100 },
    });
    expect(deepseekStyle.build().usage).toMatchObject({ cachedTokens: 900, uncachedTokens: 100 });
    expect(deepseekStyle.build().usage).not.toHaveProperty("cacheCreationTokens");

    const anthropicStyle = new StreamAssembler();
    anthropicStyle.apply({
      choices: [],
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 700, cache_creation_input_tokens: 200 },
    });
    expect(anthropicStyle.build().usage).toMatchObject({ promptTokens: 1000, completionTokens: 50, cachedTokens: 700, uncachedTokens: 100, cacheCreationTokens: 200 });

    const responsesStyle = new StreamAssembler();
    responsesStyle.apply({ usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 300 } } });
    responsesStyle.apply({ usage: { output_tokens: 50 } });
    expect(responsesStyle.build().usage).toMatchObject({ promptTokens: 1000, completionTokens: 50, cachedTokens: 300, uncachedTokens: 700 });
    responsesStyle.apply({ usage: { input_tokens_details: { cached_tokens: 0 } } });
    expect(responsesStyle.build().usage).toMatchObject({ cachedTokens: 0, cacheAccountedPromptTokens: 1000 });
  });
});

describe("estimateCost with cached tokens", () => {
  it("bills cached tokens at the cached rate when priced, full rate otherwise", () => {
    const usage = { promptTokens: 1000, completionTokens: 100, cachedTokens: 400 };
    expect(
      estimateCost(usage, { promptPerToken: 1e-6, completionPerToken: 2e-6, cachedPromptPerToken: 1e-7 }),
    ).toBeCloseTo(600 * 1e-6 + 400 * 1e-7 + 100 * 2e-6);
    expect(estimateCost(usage, { promptPerToken: 1e-6, completionPerToken: 2e-6 })).toBeCloseTo(
      1000 * 1e-6 + 100 * 2e-6,
    );
    // API-reported cost always wins.
    expect(
      estimateCost({ ...usage, costUsd: 0.0001 }, { promptPerToken: 1e-6, completionPerToken: 2e-6 }),
    ).toBe(0.0001);
  });

  it("reads cache pricing and counts writes separately from regular input", async () => {
    const fetchFn: typeof fetch = async () => Response.json({ data: [{
      id: "priced", pricing: { prompt: "0.000001", completion: "0.000002", input_cache_read: "0.0000001", input_cache_write: "0.00000125" },
    }] });
    const pricing = await new OpenRouterProvider("k", { fetchFn }).getPricing("priced");
    expect(estimateCost({ promptTokens: 1000, completionTokens: 50, cachedTokens: 700, cacheCreationTokens: 200 }, pricing))
      .toBeCloseTo(100 * 1e-6 + 50 * 2e-6 + 700 * 1e-7 + 200 * 1.25e-6);
  });
});

describe("prompt caching markers", () => {
  const sseBody = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';

  it("marks the system block cacheable only when cachePrompt is enabled", async () => {
    const bodies: any[] = [];
    const fetchFn = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const messages = [{ role: "system" as const, content: "SYS" }, { role: "user" as const, content: "hi" }];

    const cached = new OpenRouterProvider("k", { fetchFn, cachePrompt: true });
    await cached.stream("m", messages, [], () => {});
    expect(bodies[0].messages[0].content).toEqual([
      { type: "text", text: "SYS", cache_control: { type: "ephemeral" } },
    ]);

    const plain = new OpenRouterProvider("k", { fetchFn });
    await plain.stream("m", messages, [], () => {});
    expect(bodies[1].messages[0].content).toBe("SYS");
  });

  it("marks the rolling last-history message and strips the marker field", async () => {
    const bodies: any[] = [];
    const fetchFn = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const messages = [
      { role: "system" as const, content: "SYS" },
      { role: "user" as const, content: "first" },
      { role: "assistant" as const, content: "ok", cacheBreakpoint: true },
      { role: "user" as const, content: "<todos>volatile</todos>" },
    ];
    const cached = new OpenRouterProvider("k", { fetchFn, cachePrompt: true });
    await cached.stream("m", messages, [], () => {});
    expect(bodies[0].messages[2].content).toEqual([
      { type: "text", text: "ok", cache_control: { type: "ephemeral" } },
    ]);
    // marker is internal only — never sent, and the volatile tail stays plain
    expect(JSON.stringify(bodies[0])).not.toContain("cacheBreakpoint");
    expect(bodies[0].messages[3].content).toBe("<todos>volatile</todos>");

    const plain = new OpenRouterProvider("k", { fetchFn });
    await plain.stream("m", messages, [], () => {});
    expect(bodies[1].messages[2].content).toBe("ok");
  });
});

describe("prompt_cache_key", () => {
  const sseBody = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
  const tools: ToolDefinition[] = [
    { type: "function", function: { name: "read_file", description: "read", parameters: { type: "object" } } },
  ];
  const sys = [{ role: "system" as const, content: "SYS" }];

  function capture() {
    const bodies: any[] = [];
    const fetchFn = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    return { bodies, fetchFn };
  }

  it("sends a derived key by default, stable for the same prefix", async () => {
    const { bodies, fetchFn } = capture();
    const p = new OpenRouterProvider("k", { fetchFn });
    await p.stream("m", sys, tools, () => {});
    await p.stream("m", [...sys, { role: "user" as const, content: "later turns grow history" }], tools, () => {});
    expect(bodies[0].prompt_cache_key).toBe(derivePromptCacheKey(sys, tools));
    expect(bodies[1].prompt_cache_key).toBe(bodies[0].prompt_cache_key);
    await p.stream("m", [{ role: "system" as const, content: "OTHER SYS" }], tools, () => {});
    expect(bodies[2].prompt_cache_key).not.toBe(bodies[0].prompt_cache_key);
  });

  it("uses an explicit key verbatim and omits the field when disabled", async () => {
    const { bodies, fetchFn } = capture();
    await new OpenRouterProvider("k", { fetchFn, promptCacheKey: "my-key" }).stream("m", sys, tools, () => {});
    expect(bodies[0].prompt_cache_key).toBe("my-key");

    await new OpenRouterProvider("k", { fetchFn, promptCacheKey: false }).stream("m", sys, tools, () => {});
    expect(bodies[1]).not.toHaveProperty("prompt_cache_key");
  });

  it("retries without the key after a generic 400 rejection (Command Code-style)", async () => {
    const bodies: any[] = [];
    let calls = 0;
    const fetchFn = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      calls++;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            error: { message: "The provider rejected this request (type: invalid_request_error).", type: "invalid_request_error" },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const p = new OpenRouterProvider("k", { fetchFn });
    const out = await p.stream("m", sys, tools, () => {});
    expect(out.content).toBe("ok");
    expect(bodies[0].prompt_cache_key).toBeDefined();
    expect(bodies[1]).not.toHaveProperty("prompt_cache_key");
  });

  it("sends thinking level in the provider's style, and nothing when off", async () => {
    const bodies: any[] = [];
    const fetchFn = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const or = new OpenRouterProvider("k", { fetchFn, reasoningStyle: "openrouter" });
    or.setThinkingLevel("high");
    await or.stream("m", sys, tools, () => {});
    expect(bodies[0].reasoning).toEqual({ effort: "high" });
    expect(bodies[0]).not.toHaveProperty("reasoning_effort");

    const oa = new OpenRouterProvider("k", { fetchFn, reasoningStyle: "effort" });
    oa.setThinkingLevel("low");
    await oa.stream("m", sys, tools, () => {});
    expect(bodies[1].reasoning_effort).toBe("low");

    const off = new OpenRouterProvider("k", { fetchFn, reasoningStyle: "effort" });
    await off.stream("m", sys, tools, () => {});
    expect(bodies[2]).not.toHaveProperty("reasoning_effort");
    expect(bodies[2]).not.toHaveProperty("reasoning");

    const none = new OpenRouterProvider("k", { fetchFn, reasoningStyle: "none" });
    none.setThinkingLevel("medium");
    await none.stream("m", sys, tools, () => {});
    expect(bodies[3]).not.toHaveProperty("reasoning_effort");
    expect(bodies[3]).not.toHaveProperty("reasoning");
  });

  it("drops thinking fields and retries after a 400 rejection", async () => {
    const bodies: any[] = [];
    let calls = 0;
    const fetchFn = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      calls++;
      if (calls <= 2) {
        return new Response(
          JSON.stringify({ error: { message: "bad request", type: "invalid_request_error" } }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const p = new OpenRouterProvider("k", { fetchFn, reasoningStyle: "effort" });
    p.setThinkingLevel("medium");
    const out = await p.stream("m", sys, tools, () => {});
    expect(out.content).toBe("ok");
    expect(out.thinking).toEqual({ requested: "medium", sent: "rejected" });
    expect(bodies[0].reasoning_effort).toBe("medium");
    // First retry drops the cache key, second drops the thinking field.
    expect(bodies[1].reasoning_effort).toBe("medium");
    expect(bodies[2]).not.toHaveProperty("reasoning_effort");
    expect(bodies[2]).not.toHaveProperty("prompt_cache_key");

    const accepted = await p.stream("other-model", sys, tools, () => {});
    expect(accepted).toMatchObject({ model: "other-model", thinking: { requested: "medium", sent: "medium" } });
    expect(bodies[3].reasoning_effort).toBe("medium");

    // Re-setting the level re-enables sending (and the gateway now accepts it).
    p.setThinkingLevel("high");
    await p.stream("m", sys, tools, () => {});
    expect(bodies[4].reasoning_effort).toBe("high");
  });

  it("surfaces the error when the retry without the key also fails", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Response(JSON.stringify({ error: { message: "bad request", type: "invalid_request_error" } }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const p = new OpenRouterProvider("k", { fetchFn });
    await expect(p.stream("m", sys, tools, () => {})).rejects.toThrow(/bad request/);
    expect(calls).toBe(2);
  });

  it("drops orphaned tool results before sending", async () => {
    const bodies: any[] = [];
    const fetchFn = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const messages: ProviderMessage[] = [
      { role: "system", content: "SYS" },
      { role: "user", content: "summary" },
      { role: "tool", content: "orphan result", tool_call_id: "call_orphan", name: "read_file" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_kept", type: "function", function: { name: "read_file", arguments: "{}" } }],
      },
      { role: "tool", content: "kept result", tool_call_id: "call_kept", name: "read_file" },
    ];
    const p = new OpenRouterProvider("k", { fetchFn });
    await p.stream("m", messages, tools, () => {});

    expect(bodies[0].messages.map((m: any) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(bodies[0].messages.some((m: any) => m.tool_call_id === "call_orphan")).toBe(false);
    expect(bodies[0].messages.at(-1)?.tool_call_id).toBe("call_kept");
  });
});

describe("SSE stream termination", () => {
  const streamOf = (body: string) =>
    (async () =>
      new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } })) as unknown as typeof fetch;

  it("keeps a final content chunk that ends without a trailing newline", async () => {
    const body = 'data: {"choices":[{"delta":{"content":"hi"}}]}';
    const p = new OpenRouterProvider("k", { fetchFn: streamOf(body) });
    const res = await p.stream("m", [{ role: "user", content: "hi" }], [], () => {});
    expect(res.content).toBe("hi");
  });

  it("counts a final usage chunk that ends without a trailing newline", async () => {
    const body =
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n' +
      'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}';
    const p = new OpenRouterProvider("k", { fetchFn: streamOf(body) });
    const res = await p.stream("m", [{ role: "user", content: "hi" }], [], () => {});
    expect(res.content).toBe("hi");
    expect(res.usage?.promptTokens).toBe(10);
    expect(res.usage?.completionTokens).toBe(2);
  });

  it("accumulates a final tool-call delta that ends without a trailing newline", async () => {
    const first = {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":' } },
            ],
          },
        },
      ],
    };
    const second = {
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] } }],
    };
    const body = `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(second)}`;
    const p = new OpenRouterProvider("k", { fetchFn: streamOf(body) });
    const res = await p.stream("m", [{ role: "user", content: "hi" }], [], () => {});
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]?.function.name).toBe("read_file");
    expect(JSON.parse(res.toolCalls[0]!.function.arguments)).toEqual({ path: "a.ts" });
  });

  it("accepts an unterminated [DONE] terminator", async () => {
    const body = 'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]';
    const p = new OpenRouterProvider("k", { fetchFn: streamOf(body) });
    const res = await p.stream("m", [{ role: "user", content: "hi" }], [], () => {});
    expect(res.content).toBe("done");
  });

  it("still ignores a trailing blank line and CRLF separators", async () => {
    const body = 'data: {"choices":[{"delta":{"content":"x"}}]}\r\n\r\ndata: [DONE]\r\n';
    const p = new OpenRouterProvider("k", { fetchFn: streamOf(body) });
    const res = await p.stream("m", [{ role: "user", content: "hi" }], [], () => {});
    expect(res.content).toBe("x");
  });
});
