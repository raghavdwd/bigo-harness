import { spawn } from "node:child_process";
import { z } from "zod";
import {
  BASH_OUTPUT_BUFFER_CHARS,
  DEFAULT_BASH_TIMEOUT_SEC,
  MAX_BASH_TIMEOUT_SEC,
} from "../config/constants.js";
import { SECRET_ENV_KEYS } from "../config/env.js";
import { truncate } from "../util.js";
import type { ToolSpec } from "./registry.js";

const bashSchema = z.object({
  command: z.string().min(1),
  timeoutSeconds: z.number().int().positive().max(MAX_BASH_TIMEOUT_SEC).optional(),
});

export const bash: ToolSpec = {
  name: "bash",
  description: "Run a shell command in the working directory (bash -c, timed out, output truncated). Requires permission. Use for tests/builds/git status.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string" },
      timeoutSeconds: {
        type: "number",
        description: `default ${DEFAULT_BASH_TIMEOUT_SEC}, max ${MAX_BASH_TIMEOUT_SEC}`,
      },
    },
    required: ["command"],
  },
  schema: bashSchema,
  requiresPermission: true,
  // Empty marker list: the loop treats bash specially (bounded tree snapshot).
  checkpointPaths: () => [],
  preview(raw) {
    return `$ ${bashSchema.parse(raw).command}`;
  },
  async execute(raw, ctx) {
    const args = bashSchema.parse(raw);
    const timeoutMs = (args.timeoutSeconds ?? DEFAULT_BASH_TIMEOUT_SEC) * 1000;
    const env = { ...process.env };
    for (const k of SECRET_ENV_KEYS) delete env[k];

    if (ctx.signal?.aborted) return `$ ${args.command}\n[interrupted before start]`;

    return await new Promise<string>((resolve) => {
      const child = spawn("bash", ["-c", args.command], { cwd: ctx.cwd, env });
      let out = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      const onAbort = () => child.kill("SIGTERM");
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      const collect = (d: Buffer) => {
        if (out.length < BASH_OUTPUT_BUFFER_CHARS) out += d.toString();
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      const cleanup = () => {
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
      };
      child.on("error", (err) => {
        cleanup();
        resolve(`$ ${args.command}\n[failed to start: ${err.message}]`);
      });
      child.on("close", (code, signal) => {
        cleanup();
        const status = signal ? `killed by ${signal} (timeout or interrupted)` : `exit ${code}`;
        resolve(truncate(`$ ${args.command}\n[${status}]\n${out}`));
      });
    });
  },
};
