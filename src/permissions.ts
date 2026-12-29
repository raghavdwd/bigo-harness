import readline from "node:readline";
import { DENIED_ARGS_PREVIEW_CHARS, PERMISSION_PREVIEW_CHARS } from "./config/constants.js";
import { loadSelection, saveSelection } from "./config/userConfig.js";
import { getTool, type ToolFilter } from "./tools/registry.js";
import { truncate } from "./util.js";
import type { PermissionFn } from "./agent/types.js";

export type PermissionMode = "ask" | "accept-edits" | "yolo" | "plan";

export const DEFAULT_PERMISSION_MODE: PermissionMode = "yolo";

export interface PermissionModeInfo {
  id: PermissionMode;
  label: string;
  description: string;
}

export const PERMISSION_MODES: PermissionModeInfo[] = [
  { id: "ask", label: "Ask", description: "Prompt before writes and shell commands" },
  { id: "accept-edits", label: "Accept edits", description: "Auto-approve file writes/edits; shell still prompts" },
  { id: "yolo", label: "YOLO (bypass)", description: "Run everything without prompts — session only, never persisted" },
  { id: "plan", label: "Plan (read-only)", description: "Deny writes and shell commands; exploration only" },
];

export function nextPermissionMode(current: PermissionMode, dir: 1 | -1): PermissionMode {
  const order = PERMISSION_MODES.map((m) => m.id);
  const i = order.indexOf(current);
  return order[(i + dir + order.length) % order.length];
}

export function parsePermissionMode(input: string): PermissionMode | undefined {
  const q = input.trim().toLowerCase().replace(/[\s_]+/g, "-");
  switch (q) {
    case "ask":
    case "default":
      return "ask";
    case "accept-edits":
    case "accept":
    case "edits":
      return "accept-edits";
    case "yolo":
    case "bypass":
    case "auto":
      return "yolo";
    case "plan":
    case "readonly":
    case "read-only":
      return "plan";
    default:
      return undefined;
  }
}

/** Session-allow category for "always this session": all edits, or one exact bash command. */
export function permissionCategory(toolName: string, args: Record<string, unknown>): string {
  if (toolName === "write_file" || toolName === "edit_file" || toolName === "multi_edit_file") return "edits";
  if (toolName === "bash") {
    const cmd = typeof args.command === "string" ? args.command.trim() : "";
    return cmd ? `bash:${cmd}` : "bash";
  }
  return toolName;
}

export type PermissionDecision = "allow" | "deny" | "prompt";

/** Exact bash commands allowlisted persistently in ~/.bigo/config.json. */
export function loadBashAllowlist(env: NodeJS.ProcessEnv = process.env): string[] {
  return loadSelection(env).bashAllowlist ?? [];
}

/** Persist an exact-command allow rule. Returns false if it was already present/blank. */
export function addBashAllowRule(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const cmd = command.trim();
  if (!cmd) return false;
  const rules = loadBashAllowlist(env);
  if (rules.includes(cmd)) return false;
  saveSelection({ bashAllowlist: [...rules, cmd] }, env);
  return true;
}

export function removeBashAllowRule(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const cmd = command.trim();
  const rules = loadBashAllowlist(env);
  if (!rules.includes(cmd)) return false;
  saveSelection({ bashAllowlist: rules.filter((r) => r !== cmd) }, env);
  return true;
}

export function decidePermission(
  mode: PermissionMode,
  toolName: string,
  args: Record<string, unknown>,
  sessionAllow: ReadonlySet<string>,
  persistentCommands: ReadonlySet<string> = new Set(),
  filter?: ToolFilter,
): PermissionDecision {
  const tool = getTool(toolName, filter);
  if (!tool?.requiresPermission) return "allow";
  if (mode === "plan") return "deny";
  if (mode === "yolo") return "allow";
  if (sessionAllow.has(permissionCategory(toolName, args))) return "allow";
  if (toolName === "bash" && typeof args.command === "string" && persistentCommands.has(args.command.trim())) {
    return "allow";
  }
  if (mode === "accept-edits" && permissionCategory(toolName, args) === "edits") return "allow";
  return "prompt";
}

/**
 * Readline permission policy driven by the current mode (read via `getMode`,
 * so `/permissions` can switch it mid-session). The `a` answer allowlists the
 * call's category for the rest of the session.
 */
export function createPermissionFn(getMode: () => PermissionMode, onInterrupt?: () => void): PermissionFn {
  const sessionAllow = new Set<string>();
  return async ({ toolName, args, preview, signal }) => {
    if (signal?.aborted) return false;
    const tool = getTool(toolName);
    if (!tool?.requiresPermission) return true;

    if (preview) {
      process.stderr.write(`\n${truncate(preview, PERMISSION_PREVIEW_CHARS)}\n`);
    }
    const persistent =
      toolName === "bash" ? new Set(loadBashAllowlist()) : new Set<string>();
    const decision = decidePermission(getMode(), toolName, args, sessionAllow, persistent);
    if (decision === "allow") return true;
    if (decision === "deny") {
      process.stderr.write(`Denied by plan (read-only) mode: ${toolName}\n`);
      return false;
    }

    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    const label = preview ? toolName : `${toolName} ${JSON.stringify(args).slice(0, DENIED_ARGS_PREVIEW_CHARS)}`;
    const answer: string = await new Promise((resolve) => {
      const onAbort = () => rl.close();
      signal?.addEventListener("abort", onAbort, { once: true });
      rl.once("SIGINT", () => {
        onInterrupt?.();
        rl.close();
      });
      let settled = false;
      const done = (v: string) => {
        if (!settled) {
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          resolve(v);
        }
      };
      rl.question(
        toolName === "bash"
          ? `\nAllow ${label}? [y]es · [a]lways this session · [A]lways allow this command · [n]o `
          : `\nAllow ${label}? [y/a/N] `,
        done,
      );
      rl.on("close", () => done("n")); // EOF on stdin = deny, never hang
    });
    rl.close();
    if (signal?.aborted) return false;
    const raw = answer.trim();
    if (raw === "A" && toolName === "bash" && typeof args.command === "string") {
      addBashAllowRule(args.command);
      sessionAllow.add(permissionCategory(toolName, args));
      return true;
    }
    const trimmed = raw.toLowerCase();
    if (trimmed === "a" || trimmed === "always") {
      sessionAllow.add(permissionCategory(toolName, args));
      return true;
    }
    return /^y(es)?$/.test(trimmed);
  };
}
