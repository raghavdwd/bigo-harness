import { createElement } from "react";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderToString } from "ink";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { credentialsFile, getStoredApiKey, loadCredentials, saveCredential } from "../src/config/credentials.js";
import { getEffectiveApiKey, getProviderDef, isConfigured } from "../src/providers/registry.js";
import { ApiKeyPrompt } from "../src/tui/ApiKeyPrompt.js";

let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-creds-"));
  env = { BIGO_HOME: path.join(home, ".bigo") };
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("credential store", () => {
  it("saves and loads keys with 0600 permissions", () => {
    saveCredential("openai", "sk-stored", env);
    expect(getStoredApiKey("openai", env)).toBe("sk-stored");
    expect(loadCredentials(env)).toEqual({ openai: "sk-stored" });
    if (process.platform !== "win32") {
      const mode = fs.statSync(credentialsFile(env)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it("merges providers and ignores blank keys", () => {
    saveCredential("openai", "k1", env);
    saveCredential("groq", "k2", env);
    saveCredential("groq", "   ", env);
    expect(loadCredentials(env)).toEqual({ openai: "k1", groq: "k2" });
  });

  it("env var wins over stored credential; stored makes provider configured", () => {
    const def = getProviderDef("openai")!;
    expect(isConfigured(def, env)).toBe(false);
    saveCredential("openai", "stored-key", env);
    expect(isConfigured(def, env)).toBe(true);
    expect(getEffectiveApiKey(def, env)).toBe("stored-key");
    expect(getEffectiveApiKey(def, { ...env, OPENAI_API_KEY: "env-key" })).toBe("env-key");
  });
});

describe("ApiKeyPrompt", () => {
  it("renders the masked-entry panel", () => {
    const def = getProviderDef("openai")!;
    const out = renderToString(
      createElement(ApiKeyPrompt, { def, onSubmit: () => {}, onClose: () => {}, width: 100 }),
      { columns: 100 },
    ).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    expect(out).toContain("Set OpenAI API key");
    expect(out).toContain("credentials.json");
    expect(out).toContain("paste key");
  });
});
