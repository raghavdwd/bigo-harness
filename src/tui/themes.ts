import fs from "node:fs";
import path from "node:path";
import { resolveHarnessHome } from "../config/env.js";

export interface ThemeColors {
  accent: string;
  text: string;
  muted: string;
  border: string;
  success: string;
  error: string;
  warning: string;
  info: string;
  link: string;
  code: string;
  codeBg: string;
  heading: string;
  userBg: string;
  inputBg: string;
  statusBg: string;
  toolBg: string;
  selectionBg: string;
  diffAdd: string;
  diffAddBg: string;
  diffRemove: string;
  diffRemoveBg: string;
  diffHeader: string;
  diffHeaderBg: string;
}

export interface Theme {
  name: string;
  label: string;
  description: string;
  source: "builtin" | "global" | "project";
  colors: ThemeColors;
}

export const DEFAULT_THEME_NAME = "midnight";

const midnight: ThemeColors = {
  accent: "#f0925f",
  text: "#e8e6e3",
  muted: "#9a958c",
  border: "#45403a",
  success: "#8fce62",
  error: "#f0725f",
  warning: "#e5b54d",
  info: "#6cb2d8",
  link: "#f0925f",
  code: "#97d3a0",
  codeBg: "#141a16",
  heading: "#f0925f",
  userBg: "#1d222b",
  inputBg: "#171a1f",
  statusBg: "#121317",
  toolBg: "#14171c",
  selectionBg: "#2b2118",
  diffAdd: "#7ee08a",
  diffAddBg: "#10251a",
  diffRemove: "#ff8a7a",
  diffRemoveBg: "#2b1416",
  diffHeader: "#7fb3d5",
  diffHeaderBg: "#16202b",
};

function builtin(name: string, label: string, description: string, colors: Partial<ThemeColors>): Theme {
  return { name, label, description, source: "builtin", colors: { ...midnight, ...colors } };
}

export const BUILTIN_THEMES: Theme[] = [
  builtin("midnight", "Midnight", "Default — slate panels, coral accent", {}),
  builtin("ember", "Ember", "Warm browns and amber", {
    accent: "#ff9e57", text: "#f4e9dc", muted: "#b09a83", border: "#5a4230",
    success: "#a8d46f", error: "#ff7a66", warning: "#ffc857", info: "#6fc3df",
    link: "#ff9e57", code: "#ffd479", codeBg: "#241610", heading: "#ffb26b",
    userBg: "#2a1c12", inputBg: "#20160f", statusBg: "#170f0a", toolBg: "#1c130d",
    selectionBg: "#3a2413", diffAdd: "#a5e08f", diffAddBg: "#1c2b10",
    diffRemove: "#ffa08a", diffRemoveBg: "#33150f", diffHeader: "#8fc7dd", diffHeaderBg: "#1d2830",
  }),
  builtin("dracula", "Dracula", "Purple, pink and cyan on dark violet", {
    accent: "#bd93f9", text: "#f8f8f2", muted: "#a79fc0", border: "#4a3f66",
    success: "#50fa7b", error: "#ff5555", warning: "#f1fa8c", info: "#8be9fd",
    link: "#ff79c6", code: "#50fa7b", codeBg: "#1e1b2e", heading: "#ff79c6",
    userBg: "#262036", inputBg: "#1b1829", statusBg: "#16121f", toolBg: "#1a1626",
    selectionBg: "#33254d", diffAdd: "#7dff9a", diffAddBg: "#12291c",
    diffRemove: "#ff8585", diffRemoveBg: "#33141c", diffHeader: "#8be9fd", diffHeaderBg: "#1d2438",
  }),
  builtin("matrix", "Matrix", "Green-on-black terminal", {
    accent: "#33ff66", text: "#c9ffd1", muted: "#5f9c6e", border: "#1e4d2a",
    success: "#33ff66", error: "#ff5555", warning: "#ffff66", info: "#66ffcc",
    link: "#33ff66", code: "#99ffaa", codeBg: "#04150a", heading: "#66ff99",
    userBg: "#061a0d", inputBg: "#031007", statusBg: "#020a05", toolBg: "#04120a",
    selectionBg: "#0c2b16", diffAdd: "#66ff88", diffAddBg: "#062b14",
    diffRemove: "#ff7777", diffRemoveBg: "#2b0608", diffHeader: "#66ffcc", diffHeaderBg: "#06231a",
  }),
  builtin("mono", "Mono", "High-contrast minimal grayscale", {
    accent: "#ffffff", text: "#ffffff", muted: "#9a9a9a", border: "#555555",
    success: "#d9d9d9", error: "#ff8888", warning: "#cccccc", info: "#bbbbbb",
    link: "#ffffff", code: "#eeeeee", codeBg: "#111111", heading: "#ffffff",
    userBg: "#1a1a1a", inputBg: "#0d0d0d", statusBg: "#080808", toolBg: "#101010",
    selectionBg: "#2b2b2b", diffAdd: "#e8e8e8", diffAddBg: "#222222",
    diffRemove: "#ff9999", diffRemoveBg: "#2b1111", diffHeader: "#bbbbbb", diffHeaderBg: "#1c1c1c",
  }),
];

const COLOR_KEYS = Object.keys(midnight) as (keyof ThemeColors)[];
const NAMED_COLOR_RE = /^(bright)?(black|red|green|yellow|blue|magenta|cyan|white|gray|grey)$/;
const HEX_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function isValidColor(v: unknown): v is string {
  return typeof v === "string" && (HEX_RE.test(v) || NAMED_COLOR_RE.test(v));
}

function sanitizeColors(raw: unknown, base: ThemeColors): ThemeColors {
  const out = { ...base };
  if (!raw || typeof raw !== "object") return out;
  for (const key of COLOR_KEYS) {
    const v = (raw as Record<string, unknown>)[key];
    if (isValidColor(v)) out[key] = v;
  }
  return out;
}

export function parseThemeObject(raw: unknown, fallbackName: string, source: Theme["source"]): Theme {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const colorsRaw = obj.colors && typeof obj.colors === "object" ? obj.colors : obj;
  const name =
    typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : fallbackName;
  return {
    name,
    label: typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : name,
    description: typeof obj.description === "string" ? obj.description : "",
    source,
    colors: sanitizeColors(colorsRaw, midnight),
  };
}

export interface ThemeSearchDirs {
  dir: string;
  source: "global" | "project";
}

export function themeSearchDirs(cwd: string, env: NodeJS.ProcessEnv = process.env): ThemeSearchDirs[] {
  return [
    { dir: path.join(resolveHarnessHome(env), "themes"), source: "global" },
    { dir: path.join(cwd, ".bigo", "themes"), source: "project" },
  ];
}

function loadThemeDir(dir: string, source: "global" | "project"): Theme[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const themes: Theme[] = [];
  for (const file of entries) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      themes.push(parseThemeObject(raw, path.basename(file, ".json"), source));
    } catch {
      // skip malformed theme files
    }
  }
  return themes;
}

/** Built-ins first, then global (~/.bigo/themes), then project (.bigo/themes) overrides. */
export function listThemes(cwd: string, env: NodeJS.ProcessEnv = process.env): Theme[] {
  const byName = new Map<string, Theme>();
  for (const t of BUILTIN_THEMES) byName.set(t.name, t);
  for (const { dir, source } of themeSearchDirs(cwd, env)) {
    for (const t of loadThemeDir(dir, source)) byName.set(t.name, t);
  }
  return [...byName.values()];
}

export function getTheme(name: string, cwd: string, env: NodeJS.ProcessEnv = process.env): Theme | undefined {
  const q = name.trim().toLowerCase();
  return listThemes(cwd, env).find((t) => t.name.toLowerCase() === q);
}
