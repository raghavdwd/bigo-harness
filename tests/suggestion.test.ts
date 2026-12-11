import { describe, expect, it } from "vitest";
import { cleanSuggestion } from "../src/tui/suggestion.js";

describe("cleanSuggestion", () => {
  it("takes the first non-empty line and strips quotes/bullets", () => {
    expect(cleanSuggestion('"run the tests"')).toBe("run the tests");
    expect(cleanSuggestion("- fix the flaky test\nbecause reasons")).toBe("fix the flaky test");
    expect(cleanSuggestion("`npm test`")).toBe("npm test");
    expect(cleanSuggestion("\n\n  now run it  \n")).toBe("now run it");
  });

  it("returns null for empty/garbage output", () => {
    expect(cleanSuggestion("")).toBeNull();
    expect(cleanSuggestion("   \n  ")).toBeNull();
    expect(cleanSuggestion('""')).toBeNull();
  });

  it("caps very long suggestions", () => {
    const out = cleanSuggestion("x".repeat(300));
    expect(out).toHaveLength(140);
    expect(out?.endsWith("…")).toBe(true);
  });
});
