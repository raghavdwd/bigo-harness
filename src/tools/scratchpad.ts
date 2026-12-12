import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  SCRATCH_MAX_WRITE_BYTES,
  formatScratchList,
  listScratch,
  resolveScratchPath,
} from "../scratch.js";
import { toPosixPath, truncate } from "../util.js";
import type { ToolContext, ToolSpec } from "./registry.js";

const scratchpadSchema = z.object({
  action: z.enum(["write", "read", "list", "delete"]),
  path: z.string().optional(),
  content: z.string().optional(),
});

function scratchRoot(ctx: ToolContext): string {
  if (!ctx.scratchDir) {
    throw new Error("Scratchpad is not available in this run (no session scratch directory).");
  }
  return ctx.scratchDir;
}

export const scratchpad: ToolSpec = {
  name: "scratchpad",
  description:
    "Per-session scratchpad outside the project for temporary files, intermediate scripts/outputs, and notes — prefer it over creating temp files in the working directory. Actions: write {path, content}, read {path}, list {path?}, delete {path}. Paths are relative to the scratchpad and confined to it. No permission needed; contents are disposable (fresh on /new, emptied by /scratch clear).",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["write", "read", "list", "delete"] },
      path: { type: "string", description: "scratch-relative path (required except for list)" },
      content: { type: "string", description: "file content for write" },
    },
    required: ["action"],
  },
  schema: scratchpadSchema,
  requiresPermission: false,
  async execute(raw, ctx: ToolContext) {
    const args = scratchpadSchema.parse(raw);
    const root = scratchRoot(ctx);

    if (args.action === "list") {
      const dir = args.path ? resolveScratchPath(root, args.path) : root;
      if (!fs.statSync(dir).isDirectory()) throw new Error(`Not a directory in scratchpad: ${args.path}`);
      const entries = listScratch(dir).map((e) => ({
        ...e,
        path: args.path ? toPosixPath(path.relative(root, path.join(dir, e.path))) : e.path,
      }));
      return truncate(formatScratchList(entries));
    }

    if (!args.path) throw new Error(`scratchpad ${args.action} requires a path`);
    const target = resolveScratchPath(root, args.path);

    if (args.action === "write") {
      if (args.content === undefined) throw new Error("scratchpad write requires content");
      const bytes = Buffer.byteLength(args.content, "utf8");
      if (bytes > SCRATCH_MAX_WRITE_BYTES) {
        throw new Error(`Scratchpad write exceeds ${SCRATCH_MAX_WRITE_BYTES} bytes (${args.path} is ${bytes})`);
      }
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
        throw new Error(`Is a directory in scratchpad: ${args.path}`);
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, args.content, "utf8");
      return `Wrote ${bytes} bytes to scratchpad:${args.path}`;
    }

    if (args.action === "read") {
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        throw new Error(`Not a file in scratchpad: ${args.path}`);
      }
      const text = fs.readFileSync(target, "utf8");
      if (text.includes("\0")) {
        throw new Error(`Binary file in scratchpad (cannot read as text): ${args.path}. Use bash to inspect it.`);
      }
      return truncate(text);
    }

    // delete
    if (!fs.existsSync(target)) throw new Error(`Not found in scratchpad: ${args.path}`);
    fs.rmSync(target, { recursive: true, force: true });
    return `Deleted scratchpad:${args.path}`;
  },
};
