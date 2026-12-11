#!/usr/bin/env node
import { createElement } from "react";
import readline from "node:readline";
import { render } from "ink";
import { runAgent } from "./agent/loop.js";
import { OpenRouterProvider } from "./agent/provider.js";
import {
  DEFAULT_MAX_STEPS,
  DEFAULT_MODEL,
  DEFAULT_RETRIES,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TIMEOUT_SEC,
  TOOL_CALL_LOG_CHARS,
  TOOL_RESULT_LOG_CHARS,
} from "./config/constants.js";
import { readEnv } from "./config/env.js";
import { buildSystemPrompt } from "./prompt.js";
import { createPermissionFn } from "./permissions.js";
import { SessionStore } from "./session.js";
import { TOOLS } from "./tools/registry.js";
import { App } from "./tui/App.js";

const HELP = `ai-harness — a lean coding-agent CLI

Usage:
  ai-harness                      interactive REPL
  ai-harness "<task>"             run one task, then exit
  ai-harness --print "<task>"     one task; stdout is only the model's text

Options:
  --model <id>        OpenRouter model id (default: $AI_HARNESS_MODEL or openai/gpt-4o-mini)
  --yes               auto-allow write/bash tools (use carefully)
  --max-steps <n>     max tool steps per task (default 25)
  --max-cost <usd>    stop when estimated spend exceeds this budget
  --fallback-model <id>  model to fall back to if the primary fails ($AI_HARNESS_FALLBACK_MODEL)
  --timeout <sec>     per-request timeout (default 120)
  --retries <n>       retries on retryable provider errors (default 2)
  --session <id>      use/create this session id
  --resume            resume the most recent session
  --tui               force the Ink TUI (interactive mode)
  --no-tui            use the plain readline REPL instead of the TUI
  -h, --help          show this help

Env: OPENROUTER_API_KEY (required), AI_HARNESS_MODEL, AI_HARNESS_FALLBACK_MODEL, AI_HARNESS_HOME

REPL commands: /help /model [id] /tools /session /clear /exit`;

interface Args {
  task?: string;
  print: boolean;
  yes: boolean;
  model?: string;
  fallbackModel?: string;
  maxSteps: number;
  maxCostUsd?: number;
  timeoutMs: number;
  retries: number;
  tui: boolean;
  noTui: boolean;
  sessionId?: string;
  resume: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    print: false, yes: false, maxSteps: DEFAULT_MAX_STEPS, timeoutMs: DEFAULT_TIMEOUT_MS, retries: DEFAULT_RETRIES, tui: false, noTui: false, resume: false, help: false,
  };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") args.help = true;
    else if (a === "--print") args.print = true;
    else if (a === "--yes" || a === "-y") args.yes = true;
    else if (a === "--resume") args.resume = true;
    else if (a === "--tui") args.tui = true;
    else if (a === "--no-tui") args.noTui = true;
    else if (a === "--model") args.model = argv[++i];
    else if (a === "--fallback-model") args.fallbackModel = argv[++i];
    else if (a === "--max-cost") args.maxCostUsd = Number(argv[++i]);
    else if (a === "--timeout") args.timeoutMs = (Number(argv[++i]) || DEFAULT_TIMEOUT_SEC) * 1000;
    else if (a === "--retries") args.retries = Number(argv[++i]) || 0;
    else if (a === "--session") args.sessionId = argv[++i];
    else if (a === "--max-steps") args.maxSteps = Number(argv[++i]) || 25;
    else positional.push(a);
  }
  if (positional.length) args.task = positional.join(" ");
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }

  const env = readEnv();
  const apiKey = env.openRouterApiKey;
  if (!apiKey) {
    console.error("Missing OPENROUTER_API_KEY. Set it in your environment (see https://openrouter.ai).");
    process.exit(2);
  }

  let model = args.model ?? env.defaultModel ?? DEFAULT_MODEL;
  const cwd = process.cwd();
  const provider = new OpenRouterProvider(apiKey, {
    timeoutMs: args.timeoutMs,
    maxRetries: args.retries,
    fallbackModel: args.fallbackModel ?? env.fallbackModel,
  });
  const permission = createPermissionFn(args.yes);
  const session = new SessionStore(
    args.sessionId ?? (args.resume ? SessionStore.latestId() : undefined),
  );
  const systemPrompt = buildSystemPrompt(cwd);

  const runTask = async (task: string, history: ReturnType<SessionStore["loadMessages"]>) => {
    process.stderr.write(`\n[session ${session.id} · model ${model}]\n`);
    const pricing = await provider.getPricing(model).catch(() => undefined);
    const result = await runAgent({
      provider,
      model,
      cwd,
      task,
      systemPrompt,
      history,
      maxSteps: args.maxSteps,
      maxCostUsd: args.maxCostUsd,
      pricing,
      permission,
      session,
      onText: (delta) => process.stdout.write(delta),
      onToolCall: (name, a) =>
        process.stderr.write(`\n→ ${name} ${JSON.stringify(a).slice(0, TOOL_CALL_LOG_CHARS)}\n`),
      onToolResult: (name, content, isError) =>
        process.stderr.write(`← ${name} ${isError ? "(error) " : ""}${content.split("\n")[0].slice(0, TOOL_RESULT_LOG_CHARS)}\n`),
    });
    if (!args.print) {
      process.stdout.write("\n");
      const cost = result.costUsd !== undefined ? `, $${result.costUsd.toFixed(6)}` : "";
      process.stderr.write(
        `[done: ${result.steps} step(s), ${result.usage.promptTokens}+${result.usage.completionTokens} tokens${cost}]\n`,
      );
    }
    return result;
  };

  if (args.task) {
    await runTask(args.task, args.resume || args.sessionId ? session.loadMessages() : []);
    return;
  }

  const isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (args.tui && !isTty) {
    process.stderr.write("[warn] --tui needs a TTY; falling back to the readline REPL\n");
  }
  if (!args.noTui && isTty) {
    const app = render(
      createElement(App, {
        provider,
        cwd,
        systemPrompt,
        session,
        initialModel: model,
        autoAllow: args.yes,
        maxSteps: args.maxSteps,
        maxCostUsd: args.maxCostUsd,
        resumed: Boolean(args.resume || args.sessionId),
      }),
      { exitOnCtrlC: false },
    );
    await app.waitUntilExit();
    return;
  }

  console.log(`ai-harness · model ${model} · session ${session.id}\nType /help for commands, /exit to quit.`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (prompt: string): Promise<string> =>
    new Promise((resolve) => rl.question(prompt, resolve));

  try {
    for (;;) {
      const line = (await ask("\nyou> ")).trim();
      if (!line) continue;
      if (line === "/exit" || line === "/quit") break;
      if (line === "/help") {
        console.log(HELP);
        continue;
      }
      if (line.startsWith("/model")) {
        const next = line.split(/\s+/)[1];
        if (next) {
          model = next;
          console.log(`model set to ${model}`);
        } else console.log(`current model: ${model}`);
        continue;
      }
      if (line === "/tools") {
        for (const t of TOOLS) console.log(`  ${t.name}${t.requiresPermission ? " (permission)" : ""} — ${t.description}`);
        continue;
      }
      if (line === "/session") {
        console.log(`${session.id}\n${session.file}`);
        continue;
      }
      if (line === "/clear") {
        // Start a fresh in-memory context for subsequent turns.
        session.append({ type: "clear" });
        console.log("context cleared for next task (session file kept; use a new --session to start fresh)");
        continue;
      }
      rl.pause();
      try {
        await runTask(line, session.loadMessages());
      } finally {
        rl.resume();
      }
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(`\nai-harness failed: ${(err as Error).message}`);
  process.exit(1);
});
