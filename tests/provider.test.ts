import { describe, expect, it } from "vitest";
import { derivePromptCacheKey, OpenRouterProvider, StreamAssembler } from "../src/agent/provider.js";
import type { ToolDefinition } from "../src/agent/types.js";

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

  it("retries without the key when a provider rejects prompt_cache_key", async () => {
    const bodies: any[] = [];
    let calls = 0;
    const fetchFn = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      calls++;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ error: { message: "Unrecognized request argument: prompt_cache_key" } }),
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
});
