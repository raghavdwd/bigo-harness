import { describe, expect, it } from "vitest";
import { StreamAssembler } from "../src/agent/provider.js";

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
