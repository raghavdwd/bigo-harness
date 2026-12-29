import type { ZodType } from "zod";
import type { AskQuestionFn, ToolDefinition } from "../agent/types.js";
import type { CheckpointStore } from "../checkpoint.js";
import type { BackgroundTaskManager } from "./background.js";
import type { TodoStore } from "../todo.js";
import type { SubagentManager, SpawnContext } from "../subagents/manager.js";
import { askQuestion } from "./ask.js";
import { bash } from "./bash.js";
import { delegate } from "./delegate.js";
import { diagnostics } from "./diagnostics.js";
import { editFile, glob, grep, listFiles, multiEditFile, readFile, writeFile } from "./files.js";
import { scratchpad } from "./scratchpad.js";
import { subagentStatus } from "./subagentStatus.js";
import { skill } from "./skill.js";
import { todo } from "./todo.js";
import { webFetch, webSearch } from "./web.js";

export interface ToolContext {
  cwd: string;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  askQuestion?: AskQuestionFn;
  /** Absolute per-session scratchpad directory, when this run has one. */
  scratchDir?: string;
  /** Absolute paths read/written this session; enforces read-before-edit when present. */
  readFiles?: Set<string>;
  todos?: TodoStore;
  /** File checkpoint store; the loop captures mutation targets before execute(). */
  checkpoints?: CheckpointStore;
  /** Present in the main agent (depth 0): lets `delegate` spawn children. */
  subagents?: { manager: SubagentManager; parent: SpawnContext };
  /** Owns bash child processes; foreground commands can detach to background. */
  backgroundTasks?: BackgroundTaskManager;
  onBashSuccess?: () => void;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  schema: ZodType;
  requiresPermission: boolean;
  /** Safe to run concurrently with other parallel-safe calls in the same turn. */
  parallelSafe?: boolean;
  /**
   * When set, the loop captures these project-relative paths into the turn's
   * file checkpoint before permission is asked, so a later /rewind can undo
   * this mutation (and everything after it in the turn).
   */
  checkpointPaths?: (validatedArgs: never, ctx: ToolContext) => string[];
  execute: (rawArgs: unknown, ctx: ToolContext) => Promise<string>;
  /** Optional human-readable preview (diff/command) shown at the permission prompt. Receives validated args. */
  preview?: (validatedArgs: never, ctx: ToolContext) => string | undefined;
}

export const TOOLS: ToolSpec[] = [readFile, listFiles, glob, grep, writeFile, editFile, multiEditFile, bash, diagnostics, webSearch, webFetch, delegate, subagentStatus, askQuestion, skill, scratchpad, todo];

/** Runtime-registered tools (MCP); replaced wholesale on connect/disconnect. */
let dynamicTools: ToolSpec[] = [];

export function setDynamicTools(tools: ToolSpec[]): void {
  dynamicTools = tools;
}

export function getDynamicTools(): ToolSpec[] {
  return dynamicTools;
}

function allTools(scopedTools: readonly ToolSpec[] = dynamicTools): ToolSpec[] {
  return scopedTools.length ? [...TOOLS, ...scopedTools] : TOOLS;
}

/** Tools only the main agent (depth 0) may use. */
export const MAIN_ONLY_TOOL_NAMES = new Set(["delegate", "subagent_status", "todo"]);

export interface ToolFilter {
  allowedTools?: ReadonlySet<string>;
  agentDepth?: number;
  scopedTools?: readonly ToolSpec[];
}

export function getTool(name: string, filter?: ToolFilter): ToolSpec | undefined {
  if (filter?.agentDepth !== undefined && filter.agentDepth >= 1 && MAIN_ONLY_TOOL_NAMES.has(name)) return undefined;
  if (filter?.allowedTools && !filter.allowedTools.has(name)) return undefined;
  return allTools(filter?.scopedTools).find((t) => t.name === name);
}

export function getToolDefinitions(filter?: ToolFilter): ToolDefinition[] {
  return allTools(filter?.scopedTools).filter((t) => {
    if (filter?.agentDepth !== undefined && filter.agentDepth >= 1 && MAIN_ONLY_TOOL_NAMES.has(t.name)) return false;
    if (filter?.allowedTools && !filter.allowedTools.has(t.name)) return false;
    return true;
  }).map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}
