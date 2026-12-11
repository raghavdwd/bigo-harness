import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionStore } from "../src/session.js";
import { countOccurrences, truncate } from "../src/util.js";

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-home-"));
  process.env.AI_HARNESS_HOME = home;
});
afterEach(() => {
  delete process.env.AI_HARNESS_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("session store", () => {
  it("persists messages and honours clear", () => {
    const s = new SessionStore("test-session");
    s.appendMessage({ role: "user", content: "hi" });
    s.appendMessage({ role: "system", content: "ignored" });
    expect(s.loadMessages()).toEqual([{ role: "user", content: "hi" }]);

    s.append({ type: "clear" });
    expect(s.loadMessages()).toEqual([]);

    s.appendMessage({ role: "user", content: "again" });
    expect(new SessionStore("test-session").loadMessages()).toEqual([
      { role: "user", content: "again" },
    ]);
    expect(SessionStore.latestId()).toBe("test-session");
  });
});

describe("utilities", () => {
  it("truncates long output and counts occurrences", () => {
    expect(truncate("abcdef", 3)).toContain("truncated 3 chars");
    expect(countOccurrences("ababab", "ab")).toBe(3);
    expect(countOccurrences("aaa", "")).toBe(0);
  });
});
