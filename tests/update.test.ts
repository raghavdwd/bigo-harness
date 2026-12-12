import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
let binDir: string;

beforeEach(() => {
  binDir = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-update-"));
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(binDir, "npm.cmd"), "@echo off\r\necho %*\r\nexit /b %BIGO_TEST_NPM_STATUS%\r\n");
  } else {
    fs.writeFileSync(path.join(binDir, "npm"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\nexit \"$BIGO_TEST_NPM_STATUS\"\n", { mode: 0o755 });
  }
});

afterEach(() => {
  fs.rmSync(binDir, { recursive: true, force: true });
});

it.each([0, 7])("installs the latest release and forwards npm exit status %s", (status) => {
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const result = spawnSync(process.execPath, ["--import", "tsx", cli, "update"], {
    encoding: "utf8",
    timeout: 10_000,
    env: {
      ...process.env,
      [pathKey]: `${binDir}${path.delimiter}${process.env[pathKey] ?? ""}`,
      BIGO_PROVIDER: "provider-update-must-not-load",
      BIGO_TEST_NPM_STATUS: String(status),
    },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(status);
  expect(result.stdout.trim().split(/\s+/)).toEqual(["install", "--global", "--prefer-online", "bigo-harness@latest"]);
}, 15_000);
