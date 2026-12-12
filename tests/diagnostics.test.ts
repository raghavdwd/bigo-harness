import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diagnostics } from "../src/tools/diagnostics.js";

const FAKE_TSC = `#!/usr/bin/env node
if (process.env.FAKE_TSC_MODE === "clean") process.exit(0);
console.log("src/a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.");
console.log("src/b.ts(2,1): error TS6133: 'y' is declared but its value is never read.");
process.exit(2);
`;

let dir: string;

function fakeProject(withTsconfig = true) {
  if (withTsconfig) fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}\n");
  const binDir = path.join(dir, "node_modules", ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  const bin = path.join(binDir, "tsc");
  // On Windows the shebang is ignored; the .cmd shim runs it under node (diagnostics launches via node).
  if (process.platform === "win32") fs.writeFileSync(path.join(binDir, "tsc.cmd"), `@node "%~dp0\\tsc" %*\r\n`);
  fs.writeFileSync(bin, FAKE_TSC);
  if (process.platform !== "win32") fs.chmodSync(bin, 0o755);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-diag-"));
  delete process.env.FAKE_TSC_MODE;
});
afterEach(() => {
  delete process.env.FAKE_TSC_MODE;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("diagnostics tool", () => {
  it("returns tsc errors as the result, not a failure", async () => {
    fakeProject();
    const out = await diagnostics.execute({}, { cwd: dir });
    expect(out).toContain("src/a.ts(1,7): error TS2322");
    expect(out).toContain("src/b.ts(2,1): error TS6133");
  });

  it("filters to one file and counts errors elsewhere", async () => {
    fakeProject();
    const out = await diagnostics.execute({ path: "src/a.ts" }, { cwd: dir });
    expect(out).toContain("src/a.ts(1,7): error TS2322");
    expect(out).not.toContain("TS6133");
    expect(out).toContain("1 more error elsewhere");

    const clean = await diagnostics.execute({ path: "src/c.ts" }, { cwd: dir });
    expect(clean).toContain("No diagnostics in src/c.ts");
    expect(clean).toContain("2 errors elsewhere");
  });

  it("reports a clean project", async () => {
    fakeProject();
    process.env.FAKE_TSC_MODE = "clean";
    expect(await diagnostics.execute({}, { cwd: dir })).toBe("No diagnostics found.");
  });

  it("errors clearly when there is no tsconfig.json", async () => {
    fakeProject(false);
    await expect(diagnostics.execute({}, { cwd: dir })).rejects.toThrow(/no tsconfig\.json/);
  });
});
