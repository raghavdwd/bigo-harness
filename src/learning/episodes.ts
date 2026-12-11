import fs from "node:fs";
import path from "node:path";
import { resolveHarnessHome } from "../config/env.js";
import { projectSlug } from "./memory.js";

export interface EpisodeRecord {
  ts: string;
  sessionId?: string;
  cwd: string;
  taskPreview: string;
  toolsUsed: string[];
  outcome: "completed" | "error" | "cancelled" | "stopped";
  error?: string;
  promptTokens: number;
  completionTokens: number;
  costUsd?: number;
  provider?: string;
  model?: string;
  permissionMode?: string;
}

export function episodesFile(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveHarnessHome(env), "episodes", `${projectSlug(cwd)}.jsonl`);
}

/** Append one episode record (local JSONL, previews only — no file contents/secrets). */
export function appendEpisode(
  record: Omit<EpisodeRecord, "ts" | "cwd">,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    const file = episodesFile(cwd, env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const full: EpisodeRecord = {
      ...record,
      ts: new Date().toISOString(),
      cwd,
      taskPreview: record.taskPreview.replace(/\s+/g, " ").trim().slice(0, 300),
    };
    fs.appendFileSync(file, `${JSON.stringify(full)}\n`, "utf8");
  } catch {
    // episode capture is best-effort
  }
}

export function loadEpisodes(cwd: string, env: NodeJS.ProcessEnv = process.env): EpisodeRecord[] {
  try {
    return fs
      .readFileSync(episodesFile(cwd, env), "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as EpisodeRecord];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}
