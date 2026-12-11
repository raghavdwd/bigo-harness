import { z } from "zod";
import {
  DEFAULT_BASH_TIMEOUT_SEC,
  MAX_BASH_TIMEOUT_SEC,
} from "../config/constants.js";
import { SECRET_ENV_KEYS } from "../config/env.js";
import { BackgroundTaskManager } from "./background.js";
import type { ToolSpec } from "./registry.js";

const bashSchema = z.object({
  command: z.string().min(1),
  timeoutSeconds: z.number().int().positive().max(MAX_BASH_TIMEOUT_SEC).optional(),
  run_in_background: z.boolean().optional(),
});

export const bash: ToolSpec = {
  name: "bash",
  description:
    "Run a shell command in the working directory (bash -c, timed out, output truncated). Requires permission. Use for tests/builds/git status. Set run_in_background: true for long-running commands (servers, watchers, long test suites): it returns immediately with a task id and you get a <bash_notification> with the output when it finishes. The user can also detach a running foreground command with Ctrl+B.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string" },
      timeoutSeconds: {
        type: "number",
        description: `default ${DEFAULT_BASH_TIMEOUT_SEC}, max ${MAX_BASH_TIMEOUT_SEC}; unset = no timeout when run_in_background`,
      },
      run_in_background: {
        type: "boolean",
        description: "run detached; returns immediately, completion arrives as <bash_notification>",
      },
    },
    required: ["command"],
  },
  schema: bashSchema,
  requiresPermission: true,
  // Empty marker list: the loop treats bash specially (bounded tree snapshot).
  checkpointPaths: () => [],
  preview(raw) {
    const args = bashSchema.parse(raw);
    return `$ ${args.command}${args.run_in_background ? "  (background)" : ""}`;
  },
  async execute(raw, ctx) {
    const args = bashSchema.parse(raw);
    const env = { ...process.env };
    for (const k of SECRET_ENV_KEYS) delete env[k];

    if (ctx.signal?.aborted) return `$ ${args.command}\n[interrupted before start]`;

    const manager = ctx.backgroundTasks ?? new BackgroundTaskManager();
    const timeoutMs = args.run_in_background
      ? args.timeoutSeconds !== undefined
        ? args.timeoutSeconds * 1000
        : null
      : (args.timeoutSeconds ?? DEFAULT_BASH_TIMEOUT_SEC) * 1000;

    const { id, foregroundPromise } = manager.spawnBash({
      command: args.command,
      cwd: ctx.cwd,
      env,
      signal: ctx.signal,
      timeoutMs,
      background: args.run_in_background === true,
    });
    if (args.run_in_background) {
      return `$ ${args.command}\n[started in background as ${id}]`;
    }
    return foregroundPromise!;
  },
};
