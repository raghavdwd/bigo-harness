import fs from "node:fs";
import path from "node:path";
import { resolveHarnessHome } from "../config/env.js";
import { projectSlug } from "./memory.js";

export function promptsDir(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveHarnessHome(env), "projects", projectSlug(cwd), "prompts");
}

export function listPromptVersions(cwd: string, env: NodeJS.ProcessEnv = process.env): number[] {
  try {
    return fs
      .readdirSync(promptsDir(cwd, env))
      .flatMap((f) => {
        const m = /^v(\d+)\.md$/.exec(f);
        return m ? [Number(m[1])] : [];
      })
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

function activePromptFile(cwd: string, env: NodeJS.ProcessEnv): string {
  return path.join(promptsDir(cwd, env), "active.json");
}

/** Active version is per-project (no cross-project prompt leakage). */
export function getActivePromptVersion(cwd: string, env: NodeJS.ProcessEnv = process.env): number {
  try {
    const parsed = JSON.parse(fs.readFileSync(activePromptFile(cwd, env), "utf8")) as {
      version?: unknown;
    };
    return typeof parsed.version === "number" && parsed.version > 0 ? parsed.version : 0;
  } catch {
    return 0;
  }
}

export function loadActivePromptAddendum(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const version = getActivePromptVersion(cwd, env);
  if (!version) return "";
  try {
    return fs.readFileSync(path.join(promptsDir(cwd, env), `v${version}.md`), "utf8");
  } catch {
    return "";
  }
}

export function savePromptVersion(
  text: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const dir = promptsDir(cwd, env);
  fs.mkdirSync(dir, { recursive: true });
  const versions = listPromptVersions(cwd, env);
  const version = (versions[versions.length - 1] ?? 0) + 1;
  fs.writeFileSync(path.join(dir, `v${version}.md`), text.endsWith("\n") ? text : `${text}\n`, "utf8");
  setActivePromptVersion(version, cwd, env);
  return version;
}

export function setActivePromptVersion(
  version: number,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const dir = promptsDir(cwd, env);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(activePromptFile(cwd, env), `${JSON.stringify({ version })}\n`, "utf8");
}

/** Step the active prompt version back to the previous saved one (0 = none). */
export function rollbackPrompt(cwd: string, env: NodeJS.ProcessEnv = process.env): number {
  const current = getActivePromptVersion(cwd, env);
  const previous = listPromptVersions(cwd, env).filter((v) => v < current).pop() ?? 0;
  setActivePromptVersion(previous, cwd, env);
  return previous;
}
