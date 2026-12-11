import readline from "node:readline";
import { DENIED_ARGS_PREVIEW_CHARS, PERMISSION_PREVIEW_CHARS } from "./config/constants.js";
import { getTool } from "./tools/registry.js";
import { truncate } from "./util.js";
import type { PermissionFn } from "./agent/types.js";

/**
 * Permission policy: read-only tools are always allowed; write/bash tools
 * prompt (showing a diff/command preview) unless `autoAllow` (--yes) is set.
 * Denied calls become tool errors the model can react to.
 */
export function createPermissionFn(autoAllow: boolean): PermissionFn {
  return async ({ toolName, args, preview }) => {
    const tool = getTool(toolName);
    if (!tool?.requiresPermission) return true;

    if (preview) {
      process.stderr.write(`\n${truncate(preview, PERMISSION_PREVIEW_CHARS)}\n`);
    }
    if (autoAllow) return true;

    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    const label = preview ? toolName : `${toolName} ${JSON.stringify(args).slice(0, DENIED_ARGS_PREVIEW_CHARS)}`;
    const answer: string = await new Promise((resolve) => {
      let settled = false;
      const done = (v: string) => {
        if (!settled) {
          settled = true;
          resolve(v);
        }
      };
      rl.question(`\nAllow ${label}? [y/N] `, done);
      rl.on("close", () => done("n")); // EOF on stdin = deny, never hang
    });
    rl.close();
    return /^y(es)?$/i.test(answer.trim());
  };
}
