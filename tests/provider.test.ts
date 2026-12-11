import { describe, expect, it } from "vitest";
import { OpenRouterProvider, StreamAssembler } from "../src/agent/provider.js";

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
