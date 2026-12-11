import { createElement } from "react";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderToString } from "ink";
import { afterEach, describe, expect, it } from "vitest";
import { loadSelection, saveSelection } from "../src/config/userConfig.js";
import {
  filterModels,
  filterProviders,
  formatContext,
  formatPricing,
  ModelPicker,
  windowRange,
} from "../src/tui/ModelPicker.js";
import {
  createProvider,
  getProviderDef,
  isConfigured,
  listProviderDefs,
  listProviderStatuses,
  pickDefaultProviderId,
} from "../src/providers/registry.js";

afterEach(() => {
  delete process.env.OPENAI_API_KEY;
  delete process.env.CMD_API_KEY;
  delete process.env.BIGO_PROMPT_CACHE_KEY;
});

describe("provider registry", () => {
  it("picks explicit env provider, else first keyed, else openrouter", () => {
    expect(pickDefaultProviderId({ AI_HARNESS_PROVIDER: "groq" })).toBe("groq");
    expect(pickDefaultProviderId({ OPENAI_API_KEY: "k" })).toBe("openai");
    expect(pickDefaultProviderId({ OPENROUTER_API_KEY: "k", OPENAI_API_KEY: "k" })).toBe("openrouter");
    expect(pickDefaultProviderId({})).toBe("openrouter");
  });

  it("includes custom provider only when a base URL is configured", () => {
    expect(listProviderDefs({}).map((d) => d.id)).not.toContain("custom");
    const withCustom = listProviderDefs({ AI_HARNESS_BASE_URL: "http://localhost:9999/v1" });
    expect(withCustom.map((d) => d.id)).toContain("custom");
    expect(getProviderDef("custom", { AI_HARNESS_BASE_URL: "http://x/v1" })?.baseUrl).toBe("http://x/v1");
    expect(getProviderDef("nope")).toBeUndefined();
  });

  it("reports configured status from env keys (locals always)", () => {
    const statuses = listProviderStatuses({ OPENAI_API_KEY: "k" });
    expect(statuses.find((s) => s.def.id === "openai")?.configured).toBe(true);
    expect(statuses.find((s) => s.def.id === "openrouter")?.configured).toBe(false);
    expect(isConfigured(getProviderDef("ollama")!, {})).toBe(true);
  });

  it("registers Command Code (CMD_API_KEY, command-code alias, default pick)", () => {
    const def = getProviderDef("commandcode")!;
    expect(def.baseUrl).toBe("https://api.commandcode.ai/provider/v1");
    expect(def.envKey).toBe("CMD_API_KEY");
    expect(def.requiresKey).toBe(true);
    expect(def.chatCompletionsOnly).toBe(true);
    expect(def.defaultModel).toBe("deepseek/deepseek-v4-flash");
    expect(getProviderDef("command-code")?.id).toBe("commandcode");
    expect(isConfigured(def, { CMD_API_KEY: "k" })).toBe(true);
    expect(isConfigured(def, {})).toBe(false);
    expect(pickDefaultProviderId({ CMD_API_KEY: "k" })).toBe("commandcode");
  });

  it("saved selection round-trips through config.json", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cfg-"));
    const env = { AI_HARNESS_HOME: home };
    saveSelection({ providerId: "groq", model: "llama-3.3-70b-versatile" }, env);
    expect(loadSelection(env)).toEqual({ providerId: "groq", model: "llama-3.3-70b-versatile" });
    saveSelection({ model: "llama-3.1-8b-instant" }, env);
    expect(loadSelection(env).providerId).toBe("groq");
    expect(loadSelection(env).model).toBe("llama-3.1-8b-instant");
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe("createProvider + listModels", () => {
  it("sends the env API key and filters non-chat models", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    let auth = "";
    const fetchFn = (async (_url: string, init?: { headers?: Record<string, string> }) => {
      auth = init?.headers?.Authorization ?? "";
      return Response.json({
        data: [
          { id: "gpt-x" },
          { id: "text-embedding-3-small" },
          { id: "whisper-1" },
          { id: "gpt-y", context_length: 128000 },
        ],
      });
    }) as unknown as typeof fetch;

    const provider = createProvider("openai", { fetchFn });
    const models = await provider.listModels!();
    expect(auth).toBe("Bearer test-key");
    expect(models.map((m) => m.id)).toEqual(["gpt-x", "gpt-y"]);
    expect(models[1].contextLength).toBe(128000);
  });

  it("filters Command Code models to chat-completions-capable ones", async () => {
    process.env.CMD_API_KEY = "cmd-test-key";
    let auth = "";
    let url = "";
    const fetchFn = (async (u: string, init?: { headers?: Record<string, string> }) => {
      url = u;
      auth = init?.headers?.Authorization ?? "";
      return Response.json({
        data: [
          { id: "deepseek/deepseek-v4-flash", supported_endpoints: ["/chat/completions", "/responses"] },
          { id: "claude-sonnet-4-6", supported_endpoints: ["/messages"] },
          { id: "some/model-no-field" },
        ],
      });
    }) as unknown as typeof fetch;

    const provider = createProvider("commandcode", { fetchFn });
    const models = await provider.listModels!();
    expect(url).toBe("https://api.commandcode.ai/provider/v1/models");
    expect(auth).toBe("Bearer cmd-test-key");
    expect(models.map((m) => m.id)).toEqual(["deepseek/deepseek-v4-flash", "some/model-no-field"]);
  });

  it("sends prompt_cache_key for every provider, honoring BIGO_PROMPT_CACHE_KEY", async () => {
    const bodies: any[] = [];
    const fetchFn = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;
    const msgs = [{ role: "system" as const, content: "SYS" }];

    await createProvider("groq", { fetchFn }).stream("m", msgs, [], () => {});
    expect(typeof bodies[0].prompt_cache_key).toBe("string");

    process.env.BIGO_PROMPT_CACHE_KEY = "shared-key";
    await createProvider("commandcode", { fetchFn }).stream("m", msgs, [], () => {});
    expect(bodies[1].prompt_cache_key).toBe("shared-key");

    process.env.BIGO_PROMPT_CACHE_KEY = "off";
    await createProvider("openai", { fetchFn }).stream("m", msgs, [], () => {});
    expect(bodies[2]).not.toHaveProperty("prompt_cache_key");
  });

  it("throws for unknown providers", () => {
    expect(() => createProvider("nope")).toThrow(/Unknown provider/);
  });
});

describe("picker helpers", () => {
  it("filters providers and models by substring", () => {
    const statuses = listProviderStatuses({ OPENAI_API_KEY: "k" });
    expect(filterProviders(statuses, "open").map((s) => s.def.id)).toEqual(["openrouter", "openai"]);
    expect(filterModels([{ id: "gpt-4o" }, { id: "llama-3" }], "gPT").map((m) => m.id)).toEqual(["gpt-4o"]);
  });

  it("windows long lists around the selection", () => {
    expect(windowRange(100, 0, 10)).toEqual([0, 10]);
    expect(windowRange(100, 50, 10)).toEqual([45, 55]);
    expect(windowRange(100, 99, 10)).toEqual([90, 100]);
    expect(windowRange(5, 2, 10)).toEqual([0, 5]);
  });

  it("formats context and pricing", () => {
    expect(formatContext(128000)).toBe("128k ctx");
    expect(formatContext(2_000_000)).toBe("2M ctx");
    expect(formatContext(undefined)).toBe("");
    expect(formatPricing({ id: "x", pricing: { promptPerToken: 0, completionPerToken: 0 } })).toBe("free");
    expect(formatPricing({ id: "x", pricing: { promptPerToken: 1e-6, completionPerToken: 2e-6 } })).toBe(
      "$1.00/$2.00 per 1M",
    );
  });

  it("renders the provider list with configured/missing-key markers", async () => {
    const statuses = listProviderStatuses({ OPENAI_API_KEY: "k" });
    const out = renderToString(
      createElement(ModelPicker, {
        statuses,
        currentProviderId: "openai",
        currentModel: "gpt-4o-mini",
        loadModels: async () => [],
        onSelect: () => {},
        onClose: () => {},
        width: 100,
      }),
      { columns: 100 },
    ).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    expect(out).toContain("Select provider");
    expect(out).toContain("OpenRouter");
    expect(out).toContain("set OPENROUTER_API_KEY");
    expect(out).toContain("OPENAI_API_KEY");
    expect(out).toContain("Ollama (local)");
  });
});
