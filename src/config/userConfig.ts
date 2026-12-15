import fs from "node:fs";
import path from "node:path";
import { resolveHarnessHome } from "./env.js";

export interface SavedSelection {
  providerId?: string;
  model?: string;
  instructions?: string;
  theme?: string;
  thinkingLevel?: string;
  permissionMode?: string;
  bashAllowlist?: string[];
  contextWindows?: Record<string, number>;
}

export function userConfigFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveHarnessHome(env), "config.json");
}

export function loadSelection(env: NodeJS.ProcessEnv = process.env): SavedSelection {
  try {
    const raw = fs.readFileSync(userConfigFile(env), "utf8");
    const parsed = JSON.parse(raw) as SavedSelection;
    return {
      ...(typeof parsed.providerId === "string" ? { providerId: parsed.providerId } : {}),
      ...(typeof parsed.model === "string" ? { model: parsed.model } : {}),
      ...(typeof parsed.instructions === "string" ? { instructions: parsed.instructions } : {}),
      ...(typeof parsed.theme === "string" ? { theme: parsed.theme } : {}),
      ...(typeof parsed.thinkingLevel === "string" ? { thinkingLevel: parsed.thinkingLevel } : {}),
      ...(typeof parsed.permissionMode === "string" ? { permissionMode: parsed.permissionMode } : {}),
      ...(parsed.contextWindows && typeof parsed.contextWindows === "object"
        ? { contextWindows: Object.fromEntries(Object.entries(parsed.contextWindows).filter(
          ([, tokens]) => Number.isSafeInteger(tokens) && tokens > 0,
        )) }
        : {}),
      ...(Array.isArray(parsed.bashAllowlist)
        ? {
            bashAllowlist: [
              ...new Set(
                parsed.bashAllowlist.filter(
                  (v): v is string => typeof v === "string" && Boolean(v.trim()),
                ),
              ),
            ],
          }
        : {}),
    };
  } catch {
    return {};
  }
}

export function saveSelection(selection: SavedSelection, env: NodeJS.ProcessEnv = process.env): void {
  const file = userConfigFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const merged = { ...loadSelection(env), ...selection };
  fs.writeFileSync(file, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
}
