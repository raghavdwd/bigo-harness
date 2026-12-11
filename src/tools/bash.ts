import { spawn } from "node:child_process";
import { z } from "zod";
import { truncate } from "../util.js";
import type { ToolSpec } from "./registry.js";

const bashSchema = z.object({
  command: z.string().min(1),
  timeoutSeconds: z.number().int().positive().max(600).optional(),
});

const SECRET_ENV = ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];

export const bash: ToolSpec = {
  name: "bash",
  description: "Run a shell command in the working directory (bash -c, timed out, output truncated). Requires permission. Use for tests/builds/git status.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string" },
      timeoutSeconds: { type: "number", description: "default 60, max 600" },
    },
    required: ["command"],
  },
  schema: bashSchema,
  requiresPermission: true,
  preview(raw) {
    return `$ ${bashSchema.parse(raw).command}`;
  },
  async execute(raw, ctx) {
    const args = bashSchema.parse(raw);
    const timeoutMs = (args.timeoutSeconds ?? 60) * 1000;
    const env = { ...process.env };
    for (const k of SECRET_ENV) delete env[k];

    if (ctx.signal?.aborted) return `$ ${args.command}\n[interrupted before start]`;

    return await new Promise<string>((resolve) => {
      const child = spawn("bash", ["-c", args.command], { cwd: ctx.cwd, env });
      let out = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      const onAbort = () => child.kill("SIGTERM");
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      const collect = (d: Buffer) => {
        if (out.length < 200_000) out += d.toString();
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
