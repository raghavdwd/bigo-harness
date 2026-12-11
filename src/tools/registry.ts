import type { ZodType } from "zod";
import type { ToolDefinition } from "../agent/types.js";
import { bash } from "./bash.js";
import { editFile, grep, listFiles, readFile, writeFile } from "./files.js";
import { webSearch } from "./web.js";

export interface ToolContext {
  cwd: string;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  schema: ZodType;
  requiresPermission: boolean;
  execute: (rawArgs: unknown, ctx: ToolContext) => Promise<string>;
  /** Optional human-readable preview (diff/command) shown at the permission prompt. Receives validated args. */
  preview?: (validatedArgs: never, ctx: ToolContext) => string | undefined;
}

export const TOOLS: ToolSpec[] = [readFile, listFiles, grep, writeFile, editFile, bash, webSearch];

export function getTool(name: string): ToolSpec | undefined {
  return TOOLS.find((t) => t.name === name);
}

export function getToolDefinitions(): ToolDefinition[] {
  return TOOLS.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}
