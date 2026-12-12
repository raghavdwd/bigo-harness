import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACCENT_COLOR,
  DEFAULT_MAX_STEPS,
  DEFAULT_MODEL,
  MAX_TOOL_OUTPUT_CHARS,
} from "../src/config/constants.js";
import { ENV_KEYS, readEnv, resolveHarnessHome, SECRET_ENV_KEYS } from "../src/config/env.js";
import { loadSelection, saveSelection } from "../src/config/userConfig.js";
import { nextThinkingLevel, parseThinkingLevel } from "../src/thinking.js";
import { bash } from "../src/tools/bash.js";

describe("readEnv", () => {
  it("maps env vars to typed config", () => {
    const cfg = readEnv({
      OPENROUTER_API_KEY: "sk-test",
      BIGO_MODEL: "some/model",
      BIGO_FALLBACK_MODEL: "fallback/model",
      BIGO_API_KEY: "custom-key",
      BIGO_HOME: "/tmp/harness-home",
      HOME: "/home/u",
      NO_COLOR: "1",
    });
    expect(cfg).toEqual({
      openRouterApiKey: "sk-test",
      defaultModel: "some/model",
      fallbackModel: "fallback/model",
      customApiKey: "custom-key",
      harnessHome: "/tmp/harness-home",
      home: "/home/u",
      noColor: true,
    });
  });

  it("defaults to undefineds and noColor=false", () => {
    expect(readEnv({})).toEqual({
      openRouterApiKey: undefined,
      defaultModel: undefined,
      fallbackModel: undefined,
      harnessHome: undefined,
      home: undefined,
      noColor: false,
    });
    expect(ENV_KEYS.openRouterApiKey).toBe("OPENROUTER_API_KEY");
  });

  it("accepts legacy AI_HARNESS_* names, with BIGO_* taking precedence", () => {
    expect(readEnv({ AI_HARNESS_MODEL: "legacy/model" }).defaultModel).toBe("legacy/model");
    expect(
      readEnv({ BIGO_MODEL: "new/model", AI_HARNESS_MODEL: "legacy/model" }).defaultModel,
    ).toBe("new/model");
    expect(readEnv({ AI_HARNESS_PROVIDER: "groq" }).providerId).toBe("groq");
  });
});

describe("resolveHarnessHome", () => {
  it("prefers BIGO_HOME (or legacy AI_HARNESS_HOME), then ~/.bigo, then ./.bigo", () => {
    expect(resolveHarnessHome({ BIGO_HOME: "/x", HOME: "/h" })).toBe("/x");
    expect(resolveHarnessHome({ AI_HARNESS_HOME: "/y", HOME: "/h" })).toBe("/y");
    expect(resolveHarnessHome({ HOME: "/h" })).toBe(path.join("/h", ".bigo"));
    expect(resolveHarnessHome({})).toBe(path.join(".", ".bigo"));
  });

  it("falls back to a populated legacy ~/.ai-harness until ~/.bigo exists", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-home-"));
    try {
      fs.mkdirSync(path.join(home, ".ai-harness"));
      expect(resolveHarnessHome({ HOME: home })).toBe(path.join(home, ".ai-harness"));
      fs.mkdirSync(path.join(home, ".bigo"));
      expect(resolveHarnessHome({ HOME: home })).toBe(path.join(home, ".bigo"));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("central constants", () => {
  it("exposes the shared tunables", () => {
    expect(DEFAULT_MODEL).toBe("meta/muse-ember-1.1:free");
    expect(DEFAULT_MAX_STEPS).toBe(Infinity);
    expect(MAX_TOOL_OUTPUT_CHARS).toBe(12_000);
    expect(ACCENT_COLOR).toBe("#d97757");
    expect(SECRET_ENV_KEYS).toContain("OPENROUTER_API_KEY");
    expect(SECRET_ENV_KEYS).toContain("BIGO_API_KEY");
  });
});

describe("bash secret stripping via SECRET_ENV_KEYS", () => {
  afterEach(() => {
    delete process.env.OPENROUTER_API_KEY;
  });

  it("does not leak OPENROUTER_API_KEY into shell commands", async () => {
    process.env.OPENROUTER_API_KEY = "topsecret-value";
    const out = await bash.execute(
      { command: "printenv OPENROUTER_API_KEY || echo missing" },
      { cwd: "." },
    );
    expect(out).toContain("missing");
    expect(out).not.toContain("topsecret-value");
  });
});

describe("thinking levels", () => {
  it("parses levels case-insensitively and rejects unknown values", () => {
    expect(parseThinkingLevel("High")).toBe("high");
    expect(parseThinkingLevel(" off ")).toBe("off");
    expect(parseThinkingLevel("turbo")).toBeUndefined();
    expect(parseThinkingLevel("")).toBeUndefined();
    expect(parseThinkingLevel(undefined)).toBeUndefined();
  });

  it("cycles off → low → medium → high → off", () => {
    expect(nextThinkingLevel("off")).toBe("low");
    expect(nextThinkingLevel("low")).toBe("medium");
    expect(nextThinkingLevel("medium")).toBe("high");
    expect(nextThinkingLevel("high")).toBe("off");
  });

  it("reads BIGO_THINKING (and legacy alias) via readEnv", () => {
    expect(readEnv({ BIGO_THINKING: "medium" }).thinkingLevel).toBe("medium");
    expect(readEnv({ AI_HARNESS_THINKING: "low" }).thinkingLevel).toBe("low");
    expect(readEnv({ BIGO_THINKING: "high", AI_HARNESS_THINKING: "low" }).thinkingLevel).toBe("high");
  });

  it("persists thinkingLevel in the saved selection", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-thinking-"));
    try {
      const env = { BIGO_HOME: home, HOME: home };
      saveSelection({ thinkingLevel: "high" }, env);
      expect(loadSelection(env).thinkingLevel).toBe("high");
      saveSelection({ theme: "mono" }, env);
      expect(loadSelection(env)).toMatchObject({ thinkingLevel: "high", theme: "mono" });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
