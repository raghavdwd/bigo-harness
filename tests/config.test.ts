import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACCENT_COLOR,
  DEFAULT_MAX_STEPS,
  DEFAULT_MODEL,
  MAX_TOOL_OUTPUT_CHARS,
} from "../src/config/constants.js";
import { ENV_KEYS, readEnv, resolveHarnessHome, SECRET_ENV_KEYS } from "../src/config/env.js";
import { bash } from "../src/tools/bash.js";

describe("readEnv", () => {
  it("maps env vars to typed config", () => {
    const cfg = readEnv({
      OPENROUTER_API_KEY: "sk-test",
      AI_HARNESS_MODEL: "some/model",
      AI_HARNESS_FALLBACK_MODEL: "fallback/model",
      AI_HARNESS_HOME: "/tmp/harness-home",
      HOME: "/home/u",
      NO_COLOR: "1",
    });
    expect(cfg).toEqual({
      openRouterApiKey: "sk-test",
      defaultModel: "some/model",
      fallbackModel: "fallback/model",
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
});

describe("resolveHarnessHome", () => {
  it("prefers AI_HARNESS_HOME, then ~/.ai-harness, then ./.ai-harness", () => {
    expect(resolveHarnessHome({ AI_HARNESS_HOME: "/x", HOME: "/h" })).toBe("/x");
    expect(resolveHarnessHome({ HOME: "/h" })).toBe(path.join("/h", ".ai-harness"));
    expect(resolveHarnessHome({})).toBe(path.join(".", ".ai-harness"));
  });
});

describe("central constants", () => {
  it("exposes the shared tunables", () => {
    expect(DEFAULT_MODEL).toBe("meta/muse-ember-1.1:free");
    expect(DEFAULT_MAX_STEPS).toBe(25);
    expect(MAX_TOOL_OUTPUT_CHARS).toBe(20_000);
    expect(ACCENT_COLOR).toBe("#d97757");
    expect(SECRET_ENV_KEYS).toContain("OPENROUTER_API_KEY");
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
