import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { DEFAULT_TIMEOUT_MS } from "../config/constants.js";
import { SECRET_ENV_KEYS } from "../config/env.js";
import { toPosixPath, truncate } from "../util.js";
import { resolveWithin } from "./paths.js";
import type { ToolSpec } from "./registry.js";

const diagnosticsSchema = z.object({ path: z.string().min(1).optional() });

const TSC_ARGS = ["--noEmit", "--pretty", "false"];
const ERROR_LINE = /: error TS\d+:/;

function runTsc(cwd: string, signal?: AbortSignal): Promise<{ code: number; output: string }> {
  const env = { ...process.env };
  for (const k of SECRET_ENV_KEYS) delete env[k];
  const tsBin = path.join(cwd, "node_modules", "typescript", "bin", "tsc");
  const localBin = path.join(cwd, "node_modules", ".bin", "tsc");
  const useNode =
    (fs.existsSync(tsBin) && fs.statSync(tsBin).isFile()) ||
    (fs.existsSync(localBin) && fs.statSync(localBin).isFile());
  const bin = useNode ? process.execPath : process.platform === "win32" ? "npx.cmd" : "npx";
  const args = useNode
    ? [fs.existsSync(tsBin) ? tsBin : localBin, ...TSC_ARGS]
    : ["--no-install", "tsc", ...TSC_ARGS];
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      // A .cmd shim can only start through a shell on Windows; node itself never needs one.
      { cwd, env, timeout: DEFAULT_TIMEOUT_MS, maxBuffer: 5 * 1024 * 1024, signal, shell: !useNode && process.platform === "win32" },
      (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, output: `${stdout}${stderr}` });
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          return reject(
            new Error(
              "diagnostics: TypeScript compiler not found (no node_modules/.bin/tsc and `npx --no-install tsc` unavailable). Install typescript in the project, or run the project's typecheck with bash.",
            ),
          );
        }
        if (signal?.aborted) return reject(new Error("diagnostics interrupted"));
        // tsc exits 2 when it reports errors; the output is the result, not a failure.
        if (typeof (err as { code?: unknown }).code === "number") {
          return resolve({ code: err.code as number, output: `${stdout}${stderr}` });
        }
        reject(new Error(`diagnostics: tsc failed to run: ${String(stderr || err.message).slice(0, 300)}`));
      },
    );
  });
}

/** Keep error header lines for `rel` plus their indented continuation lines. */
function filterToFile(lines: string[], rel: string): string[] {
  const prefix = `${rel}(`;
  const out: string[] = [];
  let keeping = false;
  for (const line of lines) {
    if (toPosixPath(line).startsWith(prefix)) {
      keeping = true;
      out.push(line);
    } else if (keeping && /^\s/.test(line)) {
      out.push(line);
    } else {
      keeping = false;
    }
  }
  return out;
}

export const diagnostics: ToolSpec = {
  name: "diagnostics",
  description:
    "Run the TypeScript compiler (tsc --noEmit) on this project and return its type errors. Use after edits to verify types instead of a bash typecheck call. Optional path limits output to that file (the project is still checked whole). Requires a tsconfig.json in the working directory and an installed typescript; projects without one should use bash with their own check command.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "only report diagnostics for this file" } },
  },
  schema: diagnosticsSchema,
  requiresPermission: false,
  parallelSafe: true,
  async execute(raw, ctx) {
    const args = diagnosticsSchema.parse(raw);
    if (!fs.existsSync(path.join(ctx.cwd, "tsconfig.json"))) {
      throw new Error(
        "diagnostics: no tsconfig.json found in the working directory. Run the project's own check with bash instead (e.g. its typecheck/test script).",
      );
    }
    const realCwd = fs.realpathSync(ctx.cwd);
    const rel = args.path ? toPosixPath(path.relative(realCwd, resolveWithin(realCwd, args.path))) : undefined;
    const { code, output } = await runTsc(realCwd, ctx.signal);
    const lines = output
      .split("\n")
      .map((l) => l.replace(/^([^()]+\.tsx?)(?=\()/, (m) => m.replace(/\\/g, "/")))
      .filter((l) => l.trim() !== "");
    const errorCount = lines.filter((l) => ERROR_LINE.test(l)).length;
    if (errorCount === 0) {
      if (lines.length === 0) return code === 0 ? "No diagnostics found." : `TypeScript exited with code ${code}.`;
      return truncate(lines.join("\n"));
    }
    if (!rel) return truncate(lines.join("\n"));
    const mine = filterToFile(lines, rel);
    if (mine.length === 0) return `No diagnostics in ${rel} (${errorCount} error${errorCount === 1 ? "" : "s"} elsewhere in the project).`;
    const elsewhere = errorCount - mine.filter((l) => ERROR_LINE.test(l)).length;
    const suffix = elsewhere > 0 ? `\n(${elsewhere} more error${elsewhere === 1 ? "" : "s"} elsewhere in the project)` : "";
    return truncate(`${mine.join("\n")}${suffix}`);
  },
};
