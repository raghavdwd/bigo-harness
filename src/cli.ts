#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createElement } from "react";
import readline from "node:readline";
import { render } from "ink";
import { runAgent } from "./agent/loop.js";
import { createCostLedger, priceUsage, type AskQuestionFn, type Provider } from "./agent/types.js";
import {
  DEFAULT_MAX_STEPS,
  DEFAULT_RETRIES,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TIMEOUT_SEC,
  TOOL_CALL_LOG_CHARS,
  TOOL_RESULT_LOG_CHARS,
} from "./config/constants.js";
import { saveCredential } from "./config/credentials.js";
import { isSignedInWithChatGPT, loginWithChatGPT, logoutFromChatGPT } from "./config/chatgptAuth.js";
import { readEnv } from "./config/env.js";
import { loadSelection, saveSelection } from "./config/userConfig.js";
import { buildInitTask, getInitFilePath, hasInitFile } from "./init.js";
import { buildSystemPrompt, joinInstructions, scratchpadSection, todoSection } from "./prompt.js";
import { compactSession } from "./agent/compact.js";
import {
  createPermissionFn,
  DEFAULT_PERMISSION_MODE,
  loadBashAllowlist,
  parsePermissionMode,
  PERMISSION_MODES,
  removeBashAllowRule,
  type PermissionMode,
} from "./permissions.js";
import {
  createProvider,
  getEffectiveApiKey,
  getProviderDef,
  listProviderStatuses,
  pickDefaultProviderId,
} from "./providers/registry.js";
import { findLatestSessionForProject, listSessionsForProject, SessionStore } from "./session.js";
import { parseThinkingLevel, THINKING_LEVELS, type ThinkingLevel } from "./thinking.js";
import { CheckpointStore } from "./checkpoint.js";
import { CrossEpochRewindError, formatCheckpointList, rewindTo } from "./rewind.js";
import { clearScratch, formatScratchList, listScratch } from "./scratch.js";
import { createTodoStore, deriveTodos, formatTodos, type TodoStore } from "./todo.js";
import { SubagentManager } from "./subagents/manager.js";
import { McpManager, formatMcpServerDetail, formatMcpServers } from "./mcp/manager.js";
import { BackgroundTaskManager } from "./tools/background.js";
import { isOutside } from "./tools/paths.js";
import { buildLearnSkillTask, buildRefineSkillTask } from "./learning/distill.js";
import { appendEpisode, loadEpisodes } from "./learning/episodes.js";
import {
  clearMemory,
  forgetMemory,
  loadMemoryIndex,
  memoryIndexForPrompt,
  saveLessons,
} from "./learning/memory.js";
import { buildToolSummary, reflectAndSave } from "./learning/reflection.js";
import { curateEvalTasks, evalsFile, loadEvalTasks } from "./learning/evals.js";
import { INSTRUCTION_BENCHMARK_SUITE, runInstructionBenchmarks } from "./learning/instructionBenchmarks.js";
import { optimizePrompts } from "./learning/optimize.js";
import {
  getActivePromptVersion,
  loadActivePromptAddendum,
  rollbackPrompt,
  savePromptVersion,
} from "./learning/prompts.js";
import { formatStatsTable } from "./learning/routing.js";
import { buildSkillInvocationTask, loadSkills } from "./skills/registry.js";
import { BIGO_LOGO_LINES, BIGO_LOGO_SHORT } from "./tui/logo.js";
import { cachedPercent, entriesFromMessages, formatMaxSteps, formatUsageReport, parseMaxStepsArg, requestKey, seedHistoryFromMessages } from "./tui/state.js";
import { DEFAULT_THEME_NAME, getTheme, listThemes } from "./tui/themes.js";
import { TOOLS } from "./tools/registry.js";
import { App } from "./tui/App.js";

const HELP = `BigO Harness (bigo) — a bounded coding-agent CLI

Usage:
  bigo                            interactive TUI/REPL
  bigo update                     install the latest npm release globally
  bigo "<task>"                   run one task, then exit
  bigo --print "<task>"           one task; stdout is only the model's text
  bigo --acp                      serve Agent Client Protocol over stdio

Options:
  --model <id>        model id for the selected provider (default: $BIGO_MODEL or provider default)
  --provider <id>     provider id: openrouter, openai, chatgpt, commandcode, groq, together, deepseek, mistral, ollama, lmstudio, custom
  --chatgpt-login     sign in with ChatGPT and use your ChatGPT plan (Plus/Pro/etc.) via the chatgpt provider
  --chatgpt-logout    revoke the ChatGPT sign-in and clear saved ChatGPT tokens
  --instructions <text>  extra custom instructions for this session
  --init              generate AGENTS.md for the current project, then exit
  --theme <name>      UI theme (built-in or ~/.bigo/themes/*.json / .bigo/themes/*.json)
  --yes               auto-allow write/bash tools (use carefully; same as --yolo)
  --yolo              bypass all permission prompts, session only (use carefully; also the startup default)
  --permission-mode <mode>  ask | accept-edits | auto (yolo) | plan
  --max-steps <n>     max model steps per task; 0 or inf = unlimited (default unlimited)
  --max-cost <usd>    stop when estimated spend (incl. subagents) exceeds this budget
  --fallback-model <id>  model to fall back to if the primary fails ($BIGO_FALLBACK_MODEL)
  --timeout <sec>     per-request timeout (default 120)
  --retries <n>       retries on retryable provider errors (default 2)
  --session <id>      use/create this session id
  --resume            resume the most recent session (any project)
  -c, --continue      resume the most recent session for this project
  --tui               force the Ink TUI (interactive mode)
  --no-tui            use the plain readline REPL instead of the TUI
  --inline            render TUI inline (terminal scrollback; screen clears on exit)
  --alt-screen        force alternate-screen rendering (default; wheel or PgUp/PgDn to scroll)
  --thinking <level>  reasoning effort: off|low|medium|high (default off; BIGO_THINKING, persisted by /thinking and Ctrl+T)
  --no-subagents      disable the delegate tool (no subagents)
  --no-mcp            disable MCP servers (see ~/.bigo/mcp.json)
  --no-suggestions    disable ghost follow-up suggestions in the input box
  --no-learning       disable self-learning (episode log + learned memory)
  --learn-skill       distill a reusable skill from recent episodes, then exit
  --learn-curate      curate eval tasks from successful episodes
  learn --bench       run the instruction-following benchmarks for the selected model
  learn --bench-json  run the benchmarks and emit a JSON report
  --learn-optimize    score prompt variants on the eval set; apply only on a win (--yes to skip confirm)
  --learn-stats       print per-model success/cost stats from episodes
  --learn-rollback    roll back the active optimized prompt to the previous version
  -h, --help          show this help

Env: <PROVIDER>_API_KEY e.g. OPENROUTER_API_KEY, BIGO_PROVIDER, BIGO_MODEL,
     BIGO_FALLBACK_MODEL, BIGO_BASE_URL (custom provider), BIGO_HOME (legacy AI_HARNESS_* also accepted)

REPL commands: /help /init /theme [name] /permissions [mode] /thinking [level] /model [id] /providers /provider <id> /setkey [providerId] /new /sessions /instructions [text|clear] /remember <text> /memory /learning [on|off] /learn skill|refine <name> /skills /tasks [cancel <id>] /tools /usage /session [id] /scratch [clear] /mouse /mcp [approve|reconnect <server>|<server>] /rewind [<n>] /undo /clear /compact /max [n|inf] /exit`;

interface Args {
  task?: string;
  acp?: boolean;
  print: boolean;
  yes: boolean;
  model?: string;
  instructions?: string;
  theme?: string;
  thinking?: string;
  yolo: boolean;
  permissionMode?: string;
  init: boolean;
  providerId?: string;
  fallbackModel?: string;
  maxSteps: number;
  maxCostUsd?: number;
  timeoutMs: number;
  retries: number;
  tui: boolean;
  noTui: boolean;
  inline: boolean;
  altScreen: boolean;
  noSubagents: boolean;
  noMcp: boolean;
  noSuggestions: boolean;
  noLearning: boolean;
  learnSkill: boolean;
  learnCurate: boolean;
  learnBench?: "text" | "json";
  learnOptimize: boolean;
  learnStats: boolean;
  learnRollback: boolean;
  chatgptLogin: boolean;
  chatgptLogout: boolean;
  sessionId?: string;
  resume: boolean;
  continue: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    print: false, yes: false, yolo: false, init: false, noSubagents: false, noMcp: false, noSuggestions: false, noLearning: false, learnSkill: false, learnCurate: false, learnOptimize: false, learnStats: false, learnRollback: false, chatgptLogin: false, chatgptLogout: false, maxSteps: DEFAULT_MAX_STEPS, timeoutMs: DEFAULT_TIMEOUT_MS, retries: DEFAULT_RETRIES, tui: false, noTui: false, inline: false, altScreen: false, resume: false, continue: false, help: false,
  };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") args.help = true;
    else if (a === "--acp") args.acp = true;
    else if (a === "--print") args.print = true;
    else if (a === "--yes" || a === "-y") args.yes = true;
    else if (a === "--resume") args.resume = true;
    else if (a === "-c" || a === "--continue") args.continue = true;
    else if (a === "--tui") args.tui = true;
    else if (a === "--no-tui") args.noTui = true;
    else if (a === "--inline") args.inline = true;
    else if (a === "--alt-screen") args.altScreen = true;
    else if (a === "--no-subagents") args.noSubagents = true;
    else if (a === "--no-mcp") args.noMcp = true;
    else if (a === "--no-suggestions") args.noSuggestions = true;
    else if (a === "--no-learning") args.noLearning = true;
    else if (a === "--learn-skill") args.learnSkill = true;
    else if (a === "--learn-curate" || a === "--curate") args.learnCurate = true;
    else if (a === "--bench") args.learnBench = "text";
    else if (a === "--bench-json") args.learnBench = "json";
    else if (a === "--learn-optimize" || a === "--optimize") args.learnOptimize = true;
    else if (a === "--learn-stats" || a === "--stats") args.learnStats = true;
    else if (a === "--learn-rollback" || a === "--rollback") args.learnRollback = true;
    else if (a === "--chatgpt-login") args.chatgptLogin = true;
    else if (a === "--chatgpt-logout") args.chatgptLogout = true;
    else if (a === "--model") args.model = argv[++i];
    else if (a === "--provider") args.providerId = argv[++i];
    else if (a === "--instructions") args.instructions = argv[++i];
    else if (a === "--init") args.init = true;
    else if (a === "--theme") args.theme = argv[++i];
    else if (a === "--thinking") args.thinking = argv[++i];
    else if (a === "--yolo") args.yolo = true;
    else if (a === "--permission-mode") args.permissionMode = argv[++i];
    else if (a === "--fallback-model") args.fallbackModel = argv[++i];
    else if (a === "--max-cost") args.maxCostUsd = Number(argv[++i]);
    else if (a === "--timeout") args.timeoutMs = (Number(argv[++i]) || DEFAULT_TIMEOUT_SEC) * 1000;
    else if (a === "--retries") args.retries = Number(argv[++i]) || 0;
    else if (a === "--session") args.sessionId = argv[++i];
    else if (a === "--max-steps") {
    const raw = argv[++i]?.trim().toLowerCase();
    const n = raw === "inf" || raw === "infinity" || raw === "0" ? Infinity : Number(raw);
    args.maxSteps = Number.isFinite(n) && n > 0 ? Math.floor(n) : Infinity;
  }
    else positional.push(a);
  }
  if (positional.length) args.task = positional.join(" ");
  return args;
}

/** Readline ask_question: numbered options to stderr, answer by number or free text. */
function createReadlineAskQuestion(): AskQuestionFn {
  return async ({ question, options, optionsOnly }) => {
    process.stderr.write(`\n❯ ${question}\n`);
    options?.forEach((o, i) => process.stderr.write(`  ${i + 1}. ${o}\n`));
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
      for (;;) {
        const prompt = optionsOnly ? "Answer (number or Yes/No, default No): " : "Answer (number or custom text): ";
        const answer = await new Promise<string | null>((resolve) => {
          const onClose = () => resolve(null);
          rl.once("close", onClose);
          rl.question(prompt, (text) => {
            rl.off("close", onClose);
            resolve(text);
          });
        });
        const trimmed = answer?.trim();
        if (!trimmed) return null;
        if (/^\d+$/.test(trimmed) && options) {
          const option = options[Number(trimmed) - 1];
          if (option !== undefined) return option;
        }
        if (!optionsOnly) return trimmed;
        if (/^y(es)?$/i.test(trimmed)) return "Yes";
        if (/^no?$/i.test(trimmed)) return "No";
      }
    } finally {
      rl.close();
    }
  };
}

/** Read a line with masked echo (TTY raw mode). Returns "" on cancel/non-TTY. */
async function promptMaskedKey(prompt: string): Promise<string> {
  const stdin = process.stdin as NodeJS.ReadStream & { setRawMode?: (v: boolean) => void };
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") return "";
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  let cancelled = false;
  await new Promise<void>((resolve) => {
    let skip = 0;
    const done = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode?.(false);
      stdin.pause();
      process.stdout.write("\n");
      resolve();
    };
    const onData = (data: Buffer) => {
      for (const byte of data) {
        if (skip > 0) {
          skip--;
          continue;
        }
        if (byte === 27) {
          skip = 2; // escape sequence (arrows etc.)
        } else if (byte === 3) {
          cancelled = true;
          done();
          return;
        } else if (byte === 13 || byte === 10) {
          done();
          return;
        } else if (byte === 127 || byte === 8) {
          if (value) {
            value = value.slice(0, -1);
            process.stdout.write("\b \b");
          }
        } else if (byte >= 32 && byte < 127) {
          value += String.fromCharCode(byte);
          process.stdout.write("•");
        }
      }
    };
    stdin.on("data", onData);
  });
  return cancelled ? "" : value;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === "update") {
    const npmArgs = ["install", "--global", "--prefer-online", "bigo-harness@latest"];
    const update = process.platform === "win32"
      ? spawnSync(`npm ${npmArgs.join(" ")}`, { shell: true, stdio: "inherit" })
      : spawnSync("npm", npmArgs, { stdio: "inherit" });
    if (update.error || update.signal) {
      console.error(`BigO update failed: ${update.error?.message ?? update.signal}`);
    }
    process.exitCode = update.status ?? 1;
    return;
  }
  const args = parseArgs(argv);
  if (
    args.task === "learn" &&
    (args.learnCurate || args.learnBench || args.learnOptimize || args.learnStats || args.learnRollback)
  ) {
    args.task = undefined;
  }
  if (args.help) {
    console.log(HELP);
    return;
  }
  if (args.acp && (args.task || args.print || args.init || args.sessionId || args.resume || args.continue ||
    args.chatgptLogin || args.chatgptLogout || args.learnSkill || args.learnBench || args.learnStats ||
    args.learnCurate || args.learnOptimize || args.learnRollback || args.tui || args.noTui)) {
    throw new Error("--acp must be launched without a task, interactive mode, or a session command.");
  }
  if (args.chatgptLogin) {
    const store = await loginWithChatGPT({
      onAuthorizeUrl: (url) => console.log(`Open this URL to sign in with ChatGPT:\n${url}`),
    });
    const def = getProviderDef("chatgpt");
    saveSelection({ providerId: "chatgpt", ...(def?.defaultModel ? { model: def.defaultModel } : {}) });
    console.log(`Signed in with ChatGPT${store.email ? ` as ${store.email}` : ""}. Use --provider chatgpt (now the saved default).`);
    return;
  }
  if (args.chatgptLogout) {
    const { revoked } = await logoutFromChatGPT();
    console.log(revoked ? "Signed out of ChatGPT (session revoked)." : "Signed out of ChatGPT locally (already signed out or revocation unconfirmed). ");
    return;
  }

  const cwd = process.cwd();
  const env = readEnv();
  const saved = loadSelection();
  const providerStatuses = listProviderStatuses();
  const initialProviderId =
    args.providerId ?? env.providerId ?? saved.providerId ?? pickDefaultProviderId();
  const initialDef = getProviderDef(initialProviderId);
  if (!initialDef) {
    console.error(
      `Unknown provider: ${initialProviderId}. Available: ${providerStatuses.map((s) => s.def.id).join(", ")}`,
    );
    process.exit(2);
  }
  if (args.learnStats) {
    console.log(formatStatsTable(loadEpisodes(cwd)));
    return;
  }
  if (args.learnCurate) {
    const n = curateEvalTasks(cwd);
    console.log(
      n
        ? `Curated ${n} eval task(s) into ${evalsFile(cwd)} — add a "check" command to any line to score by exit code.`
        : "No new eval tasks (no successful episodes, or all already curated).",
    );
    return;
  }
  if (args.learnRollback) {
    if (!getActivePromptVersion(cwd)) {
      console.log("No active optimized prompt to roll back.");
      return;
    }
    const v = rollbackPrompt(cwd);
    console.log(
      v
        ? `Active optimized prompt rolled back to v${v}.`
        : "Active optimized prompt rolled back (none active now).",
    );
    return;
  }
  const missingChatGPT = Boolean(initialDef.usesChatGPTAuth && !isSignedInWithChatGPT(process.env));
  if (missingChatGPT && (args.task || args.init || args.learnSkill || args.learnBench || args.learnOptimize)) {
    console.error(
      `Not signed in with ChatGPT. Run \`bigo --chatgpt-login\` to connect your ChatGPT plan, ` +
        `or pick another provider with --provider (configured: ${
          providerStatuses.filter((s) => s.configured).map((s) => s.def.id).join(", ") || "none"
        }).`,
    );
    process.exit(2);
  }
  const missingKey = initialDef.requiresKey && !getEffectiveApiKey(initialDef);
  if (missingKey && (args.task || args.init || args.learnSkill || args.learnBench || args.learnOptimize)) {
    console.error(
      `Missing ${initialDef.envKey} for provider ${initialDef.id}. Set ${initialDef.envKey} in your environment, ` +
        `pick another provider with --provider (configured: ${
          providerStatuses.filter((s) => s.configured).map((s) => s.def.id).join(", ") || "none"
        }), or run \`bigo\` interactively and set it via /providers.`,
    );
    process.exit(2);
  }
  // Interactive launches proceed without a key: the TUI/REPL lets the user set one.

  let currentProviderId = initialProviderId;
  const configuredModel =
    args.model ??
    env.defaultModel ??
    (saved.providerId === initialProviderId ? saved.model : undefined);
  let model =
    configuredModel ??
    initialDef.defaultModel ??
    initialDef.staticModels[0] ??
    "";

  const parsedFlagThinking = args.thinking ? parseThinkingLevel(args.thinking) : undefined;
  if (args.thinking && !parsedFlagThinking) {
    console.error(`Unknown thinking level: ${args.thinking}. Available: ${THINKING_LEVELS.join(", ")}`);
    process.exit(2);
  }
  let currentThinkingLevel: ThinkingLevel =
    parsedFlagThinking ??
    parseThinkingLevel(env.thinkingLevel ?? "") ??
    parseThinkingLevel(saved.thinkingLevel ?? "") ??
    "off";

  const providerCache = new Map<string, Provider>();
  const getProvider = (id: string): Provider => {
    let p = providerCache.get(id);
    if (!p) {
      p = createProvider(id, {
        timeoutMs: args.timeoutMs,
        maxRetries: args.retries,
        fallbackModel: id === initialProviderId && !args.learnBench ? (args.fallbackModel ?? env.fallbackModel) : undefined,
      });
      p.setThinkingLevel?.(currentThinkingLevel);
      providerCache.set(id, p);
    }
    return p;
  };
  const applyThinkingLevel = (level: ThinkingLevel): void => {
    currentThinkingLevel = level;
    for (const p of providerCache.values()) p.setThinkingLevel?.(level);
    saveSelection({ thinkingLevel: level });
  };
  let provider = getProvider(initialProviderId);
  if (args.acp) {
    const mode = args.permissionMode
      ? parsePermissionMode(args.permissionMode)
      : (args.yolo || args.yes ? "yolo" : "ask");
    if (!mode) throw new Error(`Unknown permission mode: ${args.permissionMode}`);
    const { runAcp } = await import("./acp.js");
    await runAcp({
      provider,
      providerId: initialProviderId,
      getProvider,
      configuredModel,
      defaultModel: model,
      staticModels: initialDef.staticModels,
      getContextWindow: (modelId) => saved.contextWindows?.[requestKey(initialProviderId, modelId)],
      maxSteps: args.maxSteps,
      maxCostUsd: args.maxCostUsd,
      instructions: joinInstructions(env.instructions, saved.instructions, args.instructions),
      mode,
      noSubagents: args.noSubagents,
      mcpEnabled: !args.noMcp && !["0", "false", "no", "off"].includes((env.mcp ?? "").toLowerCase()),
      authError: missingChatGPT
        ? "Run bigo --chatgpt-login in a terminal before using the ChatGPT provider."
        : missingKey ? `Set ${initialDef.envKey} for provider ${initialDef.id} or select a configured provider.` : undefined,
    });
    return;
  }
  if (args.learnBench) {
    if (args.learnBench === "text") {
      console.log(`${INSTRUCTION_BENCHMARK_SUITE} · ${initialProviderId} · ${model} · thinking ${currentThinkingLevel}`);
    }
    const pricing = await provider.getPricing?.(model).catch(() => undefined);
    const result = await runInstructionBenchmarks({
      provider,
      model,
      pricing,
      costLedger: createCostLedger(args.maxCostUsd),
      maxSteps: args.maxSteps,
    }, args.instructions);
    if (args.learnBench === "json") {
      console.log(JSON.stringify({ provider: initialProviderId, thinking: currentThinkingLevel, ...result }, null, 2));
    } else {
      const costLabel = (usd: number | null | undefined) => usd == null ? "unavailable" : `$${usd.toFixed(4)}`;
      for (const test of result.cases) {
        console.log(`${test.pass ? "PASS" : "FAIL"} ${test.id} · ${test.elapsedMs} ms · ${test.tokens} tokens · cost ${costLabel(test.costUsd)}`);
        for (const failure of [...(test.failures ?? []), ...(test.error ? [test.error] : [])]) console.log(`  ${failure}`);
        if (test.changedFiles?.length) console.log(`  Changed files: ${test.changedFiles.join(", ")}`);
      }
      console.log(`${result.passed}/${result.total} passed (${Math.round(result.passRate * 100)}%) · ${result.elapsedMs} ms · ${result.totalTokens} tokens · cost ${costLabel(result.totalCostUsd)}${result.unpricedRequests ? ` · ${result.unpricedRequests} unpriced requests` : ""}`);
    }
    if (result.passed !== result.total) process.exitCode = 1;
    return;
  }
  const subagentManager = args.noSubagents ? undefined : new SubagentManager({ cwd });
  const sessionReadFiles = new Set<string>();
  let cliLastPromptTokens: number | undefined;
  const refreshProvider = (id: string) => {
    cliLastPromptTokens = undefined;
    providerCache.delete(id);
    if (id === currentProviderId) provider = getProvider(id);
  };

  const themeName = args.theme ?? env.theme ?? saved.theme ?? DEFAULT_THEME_NAME;
  const initialTheme = getTheme(themeName, cwd);
  if (!initialTheme) {
    console.error(
      `Unknown theme: ${themeName}. Available: ${listThemes(cwd).map((t) => t.name).join(", ")}`,
    );
    process.exit(2);
  }
  let currentThemeName = initialTheme.name;

  const parsedFlagMode = args.permissionMode ? parsePermissionMode(args.permissionMode) : undefined;
  if (args.permissionMode && !parsedFlagMode) {
    console.error(
      `Unknown permission mode: ${args.permissionMode}. Available: ${PERMISSION_MODES.map((m) => m.id).join(", ")}`,
    );
    process.exit(2);
  }
  const savedParsedMode = saved.permissionMode ? parsePermissionMode(saved.permissionMode) : undefined;
  const preferredPermissionMode =
    parsedFlagMode ??
    (args.yolo || args.yes ? "yolo" : undefined) ??
    parsePermissionMode(env.permissionMode ?? "") ??
    (savedParsedMode && savedParsedMode !== "yolo" ? savedParsedMode : undefined);
  let currentPermissionMode: PermissionMode = preferredPermissionMode ?? DEFAULT_PERMISSION_MODE;
  let activeRun: AbortController | undefined;
  const permission = createPermissionFn(() => currentPermissionMode, () => activeRun?.abort());
  let initialSessionId = args.sessionId;
  let resumedExisting = false;
  if (!initialSessionId && args.continue) {
    const latest = findLatestSessionForProject(cwd);
    if (!latest) {
      console.error(`No previous BigO session found for ${cwd}. Start a new one with: bigo`);
      process.exit(2);
    }
    initialSessionId = latest.id;
    resumedExisting = true;
  } else if (!initialSessionId && args.resume) {
    initialSessionId = SessionStore.latestId();
    resumedExisting = initialSessionId !== undefined;
  }
  let session = new SessionStore(initialSessionId);
  if (resumedExisting || args.sessionId) session.ensureMeta(cwd);
  const startupTranscript = resumedExisting || args.sessionId ? session.loadTranscript() : undefined;
  const startupHistory = startupTranscript?.messages ?? [];
  let sessionTodos: TodoStore = deriveTodos(startupHistory);
  const resetTodosFromSession = () => {
    sessionTodos = deriveTodos(session.loadMessages());
    sessionReadFiles.clear();
  };
  let savedInstructions = saved.instructions;
  const effectiveCustom = () =>
    joinInstructions(env.instructions, savedInstructions, args.instructions);

  const mcpEnabled =
    !args.noMcp && !["0", "false", "no", "off"].includes((env.mcp ?? "").toLowerCase());
  const mcpManager = mcpEnabled
    ? new McpManager({ cwd, onLog: (line) => process.stderr.write(`${line}\n`) })
    : undefined;
  if (mcpManager) {
    await mcpManager.start().catch((err) => {
      process.stderr.write(`[mcp] startup failed: ${(err as Error).message}\n`);
    });
  }

  const backgroundTasks = new BackgroundTaskManager();
  process.once("exit", () => backgroundTasks.shutdownSync());
  /** One-shot runs wait for agent-started background bash before exiting. */
  const waitForBackgroundTasks = async (): Promise<void> => {
    if (!backgroundTasks.hasRunning()) return;
    await backgroundTasks.waitForAll();
    for (const note of backgroundTasks.drainNotifications()) {
      process.stderr.write(`${note}\n`);
    }
  };

  let learningEnabled =
    !args.noLearning && !["0", "false", "no"].includes((env.learning ?? "").toLowerCase());
  let reflectionChain: Promise<unknown> = Promise.resolve();

  const runTask = async (task: string) => {
    await reflectionChain.catch(() => 0);
    const taskSession = session;
    const history = taskSession.loadContextMessages();
    process.stderr.write(`\n[session ${taskSession.id} · ${currentProviderId} · ${model}]\n`);
    const pricing = await provider.getPricing?.(model).catch(() => undefined);
    let contextWindowTokens = saved.contextWindows?.[requestKey(currentProviderId, model)];
    if (!contextWindowTokens) {
      try {
        contextWindowTokens = (await provider.listModels?.())?.find((m) => m.id === model)?.contextLength;
      } catch {
        contextWindowTokens = undefined;
      }
    }
    const memorySnapshot = memoryIndexForPrompt(cwd);
    const askQuestion = createReadlineAskQuestion();
    const confirmContinuation = !args.print && process.stdin.isTTY && process.stdout.isTTY ? askQuestion : undefined;
    let result;
    activeRun = new AbortController();
    try {
      result = await runAgent({
      requireVerification: true,
      signal: activeRun.signal,
      provider,
      model,
      contextWindowTokens,
      lastPromptTokens: cliLastPromptTokens,
      cwd,
      task,
      systemPrompt: buildSystemPrompt(cwd, {
        customInstructions: effectiveCustom(),
        permissionMode: currentPermissionMode,
        memorySnapshot,
        promptAddendum: loadActivePromptAddendum(cwd),
      }),
      getVolatileSection: () =>
        `${scratchpadSection(session.scratchDir)}${todoSection(sessionTodos.items)}`,
      memorySnapshot,
      history,
      maxSteps: args.maxSteps,
      maxCostUsd: args.maxCostUsd,
      pricing,
      permission,
      askQuestion,
      confirmContinuation,
      readFiles: sessionReadFiles,
      todos: sessionTodos,
      session: taskSession,
      onImageWarning: (message) => process.stderr.write(`${message}\n`),
      subagentManager,
      backgroundTasks,
      getProvider: (id: string) => getProvider(id),
      providerId: currentProviderId,
      permissionMode: currentPermissionMode,
      onSubagentEvent: (e) => {
        if (e.type === "done" && e.task.usage) taskSession.appendUsage(e.task.usage);
        process.stderr.write(
          e.type === "progress"
            ? `[subagent ${e.task.id} ${e.activity}]\n`
            : `[subagent ${e.task.id} (${e.task.type}) ${e.type === "start" ? "started" : e.task.status}]\n`,
        );
      },
      onText: (delta) => process.stdout.write(delta),
      onToolCall: (name, a) =>
        process.stderr.write(`\n→ ${name} ${JSON.stringify(a).slice(0, TOOL_CALL_LOG_CHARS)}\n`),
      onToolResult: (name, content, isError) =>
        process.stderr.write(`← ${name} ${isError ? "(error) " : ""}${content.split("\n")[0].slice(0, TOOL_RESULT_LOG_CHARS)}\n`),
      });
    } catch (err) {
      if (learningEnabled) {
        appendEpisode(
          {
            sessionId: session.id,
            taskPreview: task,
            toolsUsed: [],
            outcome: "error",
            error: (err as Error).message,
            promptTokens: 0,
            completionTokens: 0,
            provider: currentProviderId,
            model,
            permissionMode: currentPermissionMode,
          },
          cwd,
        );
      }
      throw err;
    } finally {
      activeRun = undefined;
    }
    cliLastPromptTokens = result.lastPromptTokens && result.lastPromptTokens > 0 ? result.lastPromptTokens : cliLastPromptTokens;
    if (learningEnabled) {
      const { turnMessages, userInputs } = result;
      appendEpisode(
        {
          sessionId: session.id,
          taskPreview: task,
          toolsUsed: [
            ...new Set(turnMessages.filter((m) => m.role === "tool").map((m) => m.name ?? "tool")),
          ],
          outcome: result.interrupted
            ? "cancelled"
            : result.text.includes("[stopped:")
              ? "stopped"
              : "completed",
          promptTokens: result.usage.promptTokens,
          completionTokens: result.usage.completionTokens,
          costUsd: result.costUsd,
          provider: currentProviderId,
          model,
          permissionMode: currentPermissionMode,
        },
        cwd,
      );
      if (result.completed && result.text.trim()) {
        const p = provider;
        const m = model;
        const summary = buildToolSummary(turnMessages);
        reflectionChain = reflectionChain
          .then(() =>
            reflectAndSave({
              provider: p, model: m, cwd, userInputs, resultText: result.text, toolSummary: summary,
              onUsage: (usage) => taskSession.appendUsage(priceUsage(usage, pricing)),
            }),
          )
          .catch(() => 0);
      }
    }
    if (!args.print) {
      process.stdout.write("\n");
      if (result.stoppedAtStepLimit) process.stderr.write(`Stopped after ${result.steps} steps.\n`);
      const cost = result.costUsd !== undefined
        ? `, ${result.usage.estimatedCostUsd !== undefined ? "estimated " : ""}$${result.costUsd.toFixed(6)}` : "";
      const cachePct = cachedPercent(result.usage.cacheAccountedPromptTokens ?? result.usage.promptTokens, result.usage.cachedTokens);
      const cached = cachePct !== undefined ? `, ${cachePct}% cached` : "";
      process.stderr.write(
        `[done: ${result.steps} step(s), ${result.usage.promptTokens}+${result.usage.completionTokens} tokens${cached}${cost}]\n`,
      );
    }
    if (args.task || args.init || args.learnSkill) await reflectionChain.catch(() => 0);
    return result;
  };

  if (args.learnOptimize) {
    let tasks = loadEvalTasks(cwd);
    if (!tasks.length) {
      const n = curateEvalTasks(cwd);
      console.log(`Curated ${n} eval task(s) from successful episodes.`);
      tasks = loadEvalTasks(cwd);
    }
    if (!tasks.length) {
      console.error(
        "No eval tasks available — complete some tasks first, then run: bigo learn --curate",
      );
      process.exit(2);
    }
    console.log(
      `Scoring baseline + prompt variants on ${tasks.length} eval task(s) with ${currentProviderId} · ${model} (sandboxed project copies)…`,
    );
    const result = await optimizePrompts({
      tasks,
      provider,
      model,
      makeSystemPrompt: (snapshotCwd, addendum) =>
        buildSystemPrompt(snapshotCwd, {
          customInstructions: effectiveCustom(),
          permissionMode: currentPermissionMode,
          promptAddendum: addendum ?? loadActivePromptAddendum(cwd),
        }),
    });
    const fmt = (label: string, s: { passed: number; total: number; totalTokens: number; totalCostUsd?: number }) =>
      `${label}: ${s.passed}/${s.total} passed, ${s.totalTokens} tok${s.totalCostUsd !== undefined ? `, $${s.totalCostUsd.toFixed(4)}` : ""}`;
    console.log(fmt("baseline", result.baseline));
    result.candidates.forEach((c, i) => console.log(fmt(`candidate ${i + 1}`, c.score)));
    if (!result.winner) {
      console.log("No variant beat the baseline — nothing applied.");
      return;
    }
    console.log(`\nWinning addendum:\n${result.winner.text}`);
    let apply = args.yes;
    if (!apply && process.stdin.isTTY) {
      const rlConfirm = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer: string = await new Promise((resolve) =>
        rlConfirm.question("Apply as this project's optimized prompt? [y/N] ", resolve),
      );
      rlConfirm.close();
      apply = /^y(es)?$/i.test(answer.trim());
    }
    if (!apply) {
      console.log("Not applied (re-run with --yes to apply non-interactively).");
      return;
    }
    const version = savePromptVersion(result.winner.text, cwd);
    console.log(
      `Saved as prompt v${version} and activated for this project. Roll back with: bigo learn --rollback`,
    );
    return;
  }

  if (args.init) {
    if (hasInitFile(cwd)) {
      console.error(`AGENTS.md already exists at ${getInitFilePath(cwd)} — delete or edit it directly.`);
      process.exit(2);
    }
    await runTask(buildInitTask());
    await waitForBackgroundTasks();
    return;
  }

  if (args.learnSkill) {
    await runTask(buildLearnSkillTask(loadEpisodes(cwd)));
    await waitForBackgroundTasks();
    return;
  }

  if (args.task) {
    await runTask(args.task);
    await waitForBackgroundTasks();
    return;
  }

  const isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (args.tui && !isTty) {
    process.stderr.write("[warn] --tui needs a TTY; falling back to the readline REPL\n");
  }
  if (!args.noTui && isTty) {
    const useAltScreen =
      !args.inline &&
      (args.altScreen ||
        env.altScreen === undefined ||
        ["1", "true", "yes"].includes(env.altScreen.toLowerCase()));
    const screen = createElement(App, {
      getProvider,
      refreshProvider,
      providerStatuses,
      initialProviderId,
      initialTheme,
      cwd,
      buildPrompt: (custom?: string, permissionMode?: PermissionMode, memorySnapshot?: string) =>
        buildSystemPrompt(cwd, {
          customInstructions: custom,
          permissionMode,
          memorySnapshot,
          promptAddendum: loadActivePromptAddendum(cwd),
        }),
      initialCustomInstructions: effectiveCustom(),
      session,
      initialEntries: entriesFromMessages(startupHistory, 1, startupTranscript?.completedTurns),
      initialModel: model,
      suggestionsEnabled:
        !args.noSuggestions && !["0", "false", "no"].includes((env.suggestions ?? "").toLowerCase()),
      learningEnabled,
      initialPermissionMode: preferredPermissionMode ?? DEFAULT_PERMISSION_MODE,
      initialThinkingLevel: currentThinkingLevel,
      onThinkingLevelChange: applyThinkingLevel,
      alternateScreen: useAltScreen,
      maxSteps: args.maxSteps,
      maxCostUsd: args.maxCostUsd,
      resumed: startupHistory.length > 0,
      mcpManager,
      backgroundTasks,
    });
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    // Ink probes the keyboard protocol before mounting its input handlers.
    if (!wasRaw) stdin.setRawMode(true);
    let exitSummary: unknown;
    try {
      const app = render(screen, {
        exitOnCtrlC: false,
        alternateScreen: useAltScreen,
        kittyKeyboard: { mode: "auto" },
      });
      exitSummary = await app.waitUntilExit();
    } finally {
      if (!wasRaw && stdin.isRaw) stdin.setRawMode(false);
    }
    if (!useAltScreen) {
      // Inline default: clear the visible screen on exit so relaunching feels
      // clean, while the transcript remains in terminal scrollback.
      process.stdout.write("\x1b[2J\x1b[H");
    }
    if (typeof exitSummary === "string") process.stdout.write(`${exitSummary}\n`);
    return;
  }

  console.log(
    process.stdout.columns && process.stdout.columns >= 38
      ? BIGO_LOGO_LINES.join("\n")
      : BIGO_LOGO_SHORT,
  );
  console.log(`BigO · ${currentProviderId} · ${model} · session ${session.id}\nType /help for commands, /exit to quit.`);
  if (missingKey) {
    console.log(`⚠ No API key for ${initialDef.id} — set ${initialDef.envKey}, or use /setkey [providerId]`);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  // The REPL shares stdin with the temporary permission prompt.
  rl.on("SIGINT", () => {
    if (activeRun) activeRun.abort();
    else rl.close();
  });
  // readline keeps history newest-first internally; the types don't expose it.
  const setReadlineHistory = (entries: string[]) => {
    (rl as unknown as { history: string[] }).history = entries;
  };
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
          saveSelection({ providerId: currentProviderId, model });
          console.log(`model set to ${currentProviderId} · ${model}`);
        } else console.log(`current model: ${currentProviderId} · ${model}`);
        continue;
      }
      if (line === "/providers") {
        for (const s of providerStatuses) {
          console.log(
            `  ${s.def.id === currentProviderId ? "✓" : " "} ${s.def.id} — ${s.def.label} (${s.configured ? (s.def.envKey ?? "local") : `needs ${s.def.envKey}`})`,
          );
        }
        continue;
      }
      if (line.startsWith("/provider")) {
        const next = line.split(/\s+/)[1];
        const def = next ? getProviderDef(next) : undefined;
        if (!next) console.log(`current provider: ${currentProviderId} (or use /providers)`);
        else if (!def) console.log(`unknown provider: ${next}`);
        else {
          currentProviderId = next;
          provider = getProvider(next);
          model = def.defaultModel ?? def.staticModels[0] ?? model;
          saveSelection({ providerId: currentProviderId, model });
          console.log(`provider set to ${next} · ${model}`);
        }
        continue;
      }
      if (line.startsWith("/instructions")) {
        const arg = line.slice("/instructions".length).trim();
        if (!arg) {
          console.log(effectiveCustom() ?? "(no custom instructions — set with /instructions <text>)");
        } else if (arg === "clear") {
          savedInstructions = "";
          saveSelection({ instructions: "" });
          console.log("custom instructions cleared");
        } else {
          savedInstructions = arg;
          saveSelection({ instructions: arg });
          console.log("custom instructions saved");
        }
        continue;
      }
      if (line.startsWith("/thinking")) {
        const arg = line.slice("/thinking".length).trim();
        if (!arg) {
          console.log(`thinking level: ${currentThinkingLevel} (levels: ${THINKING_LEVELS.join(" | ")})`);
        } else {
          const parsed = parseThinkingLevel(arg);
          if (!parsed) {
            console.log(`unknown thinking level: ${arg}. Available: ${THINKING_LEVELS.join(", ")}`);
          } else {
            applyThinkingLevel(parsed);
            const style = getProviderDef(currentProviderId)?.reasoningStyle;
            console.log(
              !style || style === "none"
                ? `thinking level set to ${parsed} (saved; provider ${currentProviderId} does not accept thinking levels, nothing will be sent)`
                : `thinking level set to ${parsed}`,
            );
          }
        }
        continue;
      }
      if (line.startsWith("/theme")) {
        const arg = line.slice("/theme".length).trim();
        if (!arg) {
          for (const t of listThemes(cwd)) {
            console.log(`  ${t.name === currentThemeName ? "✓" : " "} ${t.name} — ${t.label} (${t.source})`);
          }
        } else {
          const found = getTheme(arg, cwd);
          if (!found) console.log(`unknown theme: ${arg}. Available: ${listThemes(cwd).map((t) => t.name).join(", ")}`);
          else {
            currentThemeName = found.name;
            saveSelection({ theme: found.name });
            console.log(`theme set to ${found.label} (${found.name})`);
          }
        }
        continue;
      }
      if (line.startsWith("/permissions")) {
        const arg = line.slice("/permissions".length).trim();
        if (arg === "allowlist" || arg.startsWith("allowlist ")) {
          const rules = loadBashAllowlist();
          if (arg === "allowlist") {
            if (rules.length) rules.forEach((r, i) => console.log(`  ${i + 1}. ${r}`));
            else console.log("(allowlist empty — press A at a bash prompt to allow a command always)");
          } else if (arg.startsWith("allowlist remove ")) {
            const target = arg.slice("allowlist remove ".length).trim();
            const rule = /^\d+$/.test(target) ? rules[Number(target) - 1] : target;
            console.log(
              rule && removeBashAllowRule(rule)
                ? `removed from allowlist: ${rule}`
                : `no such allowlist rule: ${target || "(empty)"}`,
            );
          } else {
            console.log("Usage: /permissions allowlist | /permissions allowlist remove <command|index>");
          }
        } else if (!arg) {
          for (const m of PERMISSION_MODES) {
            console.log(`  ${m.id === currentPermissionMode ? "✓" : " "} ${m.id} — ${m.label}: ${m.description}`);
          }
        } else {
          const parsed = parsePermissionMode(arg);
          if (!parsed) {
            console.log(`unknown permission mode: ${arg}. Available: ${PERMISSION_MODES.map((m) => m.id).join(", ")}`);
          } else {
            currentPermissionMode = parsed;
            if (parsed !== "yolo") saveSelection({ permissionMode: parsed });
            console.log(
              parsed === "yolo"
                ? "⚠ YOLO permission mode: everything runs without prompts (session only — not saved)."
                : `permission mode set to ${parsed}`,
            );
          }
        }
        continue;
      }
      if (line === "/init") {
        if (hasInitFile(cwd)) {
          console.log(`AGENTS.md already exists at ${getInitFilePath(cwd)} — delete or edit it directly.`);
          continue;
        }
        rl.pause();
        try {
          await runTask(buildInitTask());
        } finally {
          rl.resume();
        }
        continue;
      }
      if (line.startsWith("/setkey")) {
        const targetId = line.split(/\s+/)[1] || currentProviderId;
        const def = getProviderDef(targetId);
        if (!def) {
          console.log(`unknown provider: ${targetId}`);
          continue;
        }
        rl.pause();
        let key = "";
        try {
          key = await promptMaskedKey(`API key for ${def.label} (input hidden): `);
        } finally {
          rl.resume();
        }
        if (!key) {
          console.log("cancelled — no key saved");
          continue;
        }
        saveCredential(targetId, key);
        providerCache.delete(targetId);
        if (targetId !== currentProviderId) {
          currentProviderId = targetId;
          model = def.defaultModel ?? def.staticModels[0] ?? model;
          saveSelection({ providerId: targetId, model });
        }
        provider = getProvider(targetId);
        console.log(`API key saved for ${def.label}`);
        continue;
      }
      if (line.startsWith("/tasks")) {
        const bgList = backgroundTasks.list();
        if (line.startsWith("/tasks cancel ")) {
          const target = line.slice("/tasks cancel ".length).trim();
          if (subagentManager?.cancel(target)) console.log(`cancelling ${target}…`);
          else if (backgroundTasks.kill(target)) console.log(`killing ${target}…`);
          else console.log(`no running task: ${target}`);
        } else if (line.startsWith("/tasks ")) {
          const target = line.slice("/tasks ".length).trim();
          const t = subagentManager?.listTasks().find((x) => x.id === target);
          const bash = bgList.find((x) => x.id === target);
          if (t) {
            console.log(`  ${t.id} · ${t.type} · ${t.status}${t.background ? " · background" : ""}`);
            console.log(`  Description: ${t.description}`);
            console.log(`  Prompt: ${t.prompt}`);
            if (t.activity) console.log(`  Now: ${t.activity}`);
            if (t.result) console.log(`  Result: ${t.result}`);
            if (t.error) console.log(`  Error: ${t.error}`);
          } else if (bash) {
            console.log(`  ${bash.id} · bash · ${bash.status}${bash.backgrounded ? " · background" : ""}`);
            console.log(`  Command: ${bash.command}`);
            if (bash.output) console.log(`  Output:\n${bash.output.slice(-2000)}`);
          } else console.log(`no such task: ${target}`);
        } else {
          const tasks = subagentManager?.listTasks() ?? [];
          if (!subagentManager && !bgList.length) console.log("(subagents disabled — restart without --no-subagents)");
          else if (!tasks.length && !bgList.length) console.log("(no subagents or background bash tasks yet)");
          for (const t of tasks)
            console.log(
              `  ${t.id} · ${t.type} · ${t.status} — ${t.description}${t.activity ? ` · ↳ ${t.activity}` : ""}`,
            );
          if (bgList.length) {
            console.log("Background bash:");
            for (const b of bgList)
              console.log(`  ${b.id} · bash · ${b.status}${b.backgrounded ? " · background" : ""} — ${b.command}`);
          }
        }
        continue;
      }
      if (line === "/skills") {
        const skills = loadSkills(cwd);
        if (!skills.length) console.log("(no skills found — add ~/.bigo/skills/<name>/SKILL.md or .bigo/skills/<name>/SKILL.md)");
        for (const s of skills) {
          console.log(
            `  ${s.name} — ${s.description} (${s.source}${s.disableModelInvocation ? ", user-only" : ""}${s.userInvocable ? "" : ", model-only"})`,
          );
        }
        continue;
      }
      if (line.startsWith("/remember")) {
        const text = line.slice("/remember".length).trim();
        if (!text) console.log("Usage: /remember <lesson to save>");
        else if (!learningEnabled) console.log("Self-learning is off — enable with /learning on (or drop --no-learning/BIGO_LEARNING=0).");
        else {
          const n = saveLessons([{ type: "feedback", title: text.slice(0, 60), lesson: text }], cwd);
          console.log(n ? `Remembered: ${text}` : "Already remembered (duplicate).");
        }
        continue;
      }
      if (line.startsWith("/memory")) {
        const arg = line.slice("/memory".length).trim();
        if (arg.startsWith("forget ")) {
          const q = arg.slice("forget ".length).trim();
          const n = q ? forgetMemory(q, cwd) : 0;
          console.log(n ? `Forgot ${n} memor${n === 1 ? "y" : "ies"} matching “${q}”.` : `No memories matching: ${q}`);
        } else if (arg === "clear") {
          console.log(`Cleared ${clearMemory(cwd)} memory file(s) for this project.`);
        } else if (arg === "refresh") {
          await reflectionChain.catch(() => 0);
          console.log("Project memory is ready for the next turn.");
        } else if (arg) {
          console.log("Usage: /memory | /memory refresh | /memory forget <text> | /memory clear");
        } else {
          const index = loadMemoryIndex(cwd).trim();
          console.log(index || "(no memories yet — corrections and /remember items are stored per project)");
        }
        continue;
      }
      if (line.startsWith("/learning")) {
        const arg = line.slice("/learning".length).trim();
        if (arg === "on" || arg === "off") {
          learningEnabled = arg === "on";
          console.log(`Self-learning ${arg} for this session.`);
        } else {
          console.log(`Self-learning is ${learningEnabled ? "on" : "off"} for this session (toggle: /learning on|off).`);
        }
        continue;
      }
      if (line === "/learn" || line.startsWith("/learn ")) {
        const arg = line.slice("/learn".length).trim();
        const [sub, ...rest] = arg.split(/\s+/).filter(Boolean);
        if (sub === "skill") {
          rl.pause();
          try {
            await runTask(buildLearnSkillTask(loadEpisodes(cwd)));
          } finally {
            rl.resume();
          }
        } else if (sub === "refine") {
          const name = rest.join(" ").trim();
          const def = loadSkills(cwd).find((s) => s.name === name);
          if (!def) {
            console.log(`unknown skill: ${name || "(none given)"}. Available: ${loadSkills(cwd).map((s) => s.name).join(", ") || "none"}`);
          } else if (isOutside(cwd, def.dir)) {
            console.log(`only project skills inside the working directory can be refined in place (${def.dir} is outside it)`);
          } else {
            rl.pause();
            try {
              await runTask(buildRefineSkillTask(def, loadEpisodes(cwd)));
            } finally {
              rl.resume();
            }
          }
        } else {
          console.log("Usage: /learn skill | /learn refine <skill-name>");
        }
        continue;
      }
      if (line === "/tools") {
        for (const t of TOOLS) console.log(`  ${t.name}${t.requiresPermission ? " (permission)" : ""} — ${t.description}`);
        continue;
      }
      if (line === "/usage") {
        console.log(formatUsageReport(session.loadUsage()));
        continue;
      }
      if (line === "/max" || line.startsWith("/max ")) {
        const arg = line.slice(4).trim();
        if (!arg) {
          console.log(`Max steps: ${formatMaxSteps(args.maxSteps)} (session only)`);
          continue;
        }
        const parsed = parseMaxStepsArg(arg);
        if (parsed === null) {
          console.log("Usage: /max | /max <n> | /max inf (reset to unlimited)");
          continue;
        }
        args.maxSteps = parsed;
        console.log(`Max steps set to ${formatMaxSteps(parsed)} for this session.`);
        continue;
      }
      if (line === "/compact") {
        const result = await compactSession(session, { provider, model }).catch((err) => {
          console.log(`compact failed: ${(err as Error).message}`);
          return null;
        });
        if (!result) console.log("(nothing to compact yet — context is still small)");
        else
          console.log(
            `context compacted · freed ~${Math.round(result.savedChars / 4).toLocaleString()} tokens${result.summarized ? " (model summary)" : " (mechanical fallback)"}`,
          );
        continue;
      }
      if (line === "/sessions") {
        const all = listSessionsForProject(cwd);
        if (!all.length) console.log("(no saved sessions for this directory yet)");
        for (const s of all.slice(0, 10)) {
          console.log(
            `  ${s.id === session.id ? "✓" : " "} ${new Date(s.modifiedAt).toLocaleString()} · ${s.projectLabel} · ${s.messageCount} msg · ${s.id}\n      ${s.preview}`,
          );
        }
        console.log("Resume one with: /session <id>");
        continue;
      }
      if (line.startsWith("/session")) {
        const sid = line.split(/\s+/)[1];
        if (!sid) {
          console.log(`${session.id}\n${session.file}`);
        } else {
          const store = new SessionStore(sid);
          if (!store.exists()) {
            console.log(`session not found: ${sid} (try /sessions)`);
          } else {
            session = store;
            session.ensureMeta(cwd);
            session.touch(cwd);
            resetTodosFromSession();
            setReadlineHistory(seedHistoryFromMessages(session.loadContextMessages()).reverse());
            console.log(`resumed session ${sid} (${session.loadMessages().length} messages)`);
          }
        }
        continue;
      }
      if (line === "/new") {
        session = new SessionStore();
        sessionTodos = createTodoStore();
        sessionReadFiles.clear();
        setReadlineHistory([]);
        console.log(`new session ${session.id} started (previous session kept — resume with /session <id> or /sessions)`);
        continue;
      }
      if (line === "/mcp" || line.startsWith("/mcp ")) {
        if (!mcpManager) {
          console.log("MCP is disabled (restart without --no-mcp / BIGO_MCP=off to enable).");
          continue;
        }
        const arg = line.slice("/mcp".length).trim();
        const [sub, target] = arg.split(/\s+/).filter(Boolean);
        try {
          if (!arg) {
            console.log(formatMcpServers(mcpManager.listServers(), mcpManager.configErrors()));
          } else if (sub === "approve" && target) {
            await mcpManager.approve(target);
            console.log(`MCP server ${target} approved and connected.`);
          } else if (sub === "reconnect" && target) {
            await mcpManager.reconnect(target);
            console.log(`MCP server ${target} reconnected.`);
          } else {
            const state = mcpManager.getServer(sub);
            console.log(
              state
                ? formatMcpServerDetail(state)
                : `unknown MCP server: ${sub}\n${formatMcpServers(mcpManager.listServers(), mcpManager.configErrors())}`,
            );
          }
        } catch (err) {
          console.log(`MCP error: ${(err as Error).message}`);
        }
        continue;
      }
      if (line === "/mouse" || line.startsWith("/mouse ")) {
        console.log("Mouse reporting only applies to the alternate-screen TUI. In the REPL your terminal's native selection already works: drag to select, then copy with its shortcut (e.g. Ctrl+Shift+C).");
        continue;
      }
      if (line === "/scratch" || line.startsWith("/scratch ")) {
        const arg = line.slice("/scratch".length).trim();
        if (arg === "clear") {
          const n = clearScratch(session.scratchDir);
          console.log(n ? `Scratchpad cleared (${n} ${n === 1 ? "entry" : "entries"} removed).` : "(scratchpad already empty)");
        } else if (arg) {
          console.log("Usage: /scratch | /scratch clear");
        } else {
          console.log(`Scratchpad ${session.scratchDir}`);
          console.log(formatScratchList(listScratch(session.scratchDir)));
        }
        continue;
      }
      if (line === "/rewind" || line.startsWith("/rewind ") || line === "/undo") {
        const store = new CheckpointStore(session.id, session.sessionsDir);
        const metas = store.list();
        const doRewind = (seq: number): void => {
          const meta = metas.find((m) => m.turnSeq === seq);
          if (!meta) {
            console.log(`no checkpoint #${seq} (try /rewind to list)`);
            return;
          }
          let outcome;
          try {
            outcome = rewindTo(store, session, cwd, meta);
          } catch (err) {
            console.log(err instanceof CrossEpochRewindError ? err.message : `rewind failed: ${(err as Error).message}`);
            return;
          }
          if (!outcome) return;
          sessionReadFiles.clear();
          resetTodosFromSession();
          console.log(
            `rewound to checkpoint #${meta.turnSeq} ("${meta.promptPreview}") — restored ${outcome.restoredFiles.length} file(s)${outcome.restoredFiles.length ? `: ${outcome.restoredFiles.join(", ")}` : ""}; context truncated to ${outcome.truncatedTo} message(s)`,
          );
        };
        if (line === "/undo") {
          const latest = metas[metas.length - 1];
          if (!latest) console.log("nothing to undo — no checkpoints in this session");
          else doRewind(latest.turnSeq);
        } else {
          const arg = line.split(/\s+/)[1];
          if (!arg) console.log(formatCheckpointList(metas));
          else {
            const seq = Number(arg);
            if (!Number.isInteger(seq) || seq < 1) console.log("usage: /rewind — list checkpoints; /rewind <n> — restore checkpoint #n");
            else doRewind(seq);
          }
        }
        continue;
      }
      if (line === "/clear") {
        // Start a fresh in-memory context for subsequent turns.
        session.append({ type: "clear" });
        sessionTodos = createTodoStore();
        sessionReadFiles.clear();
        console.log("context cleared for next task (session file kept; /new starts a fresh session)");
        continue;
      }
      if (line === "/todos") {
        console.log(formatTodos(sessionTodos));
        continue;
      }
      if (line.startsWith("/")) {
        const [cmd, ...rest] = line.split(/\s+/);
        const mcpPrompt = mcpManager?.promptCommands().find((p) => `/${p.command}` === cmd);
        if (mcpPrompt && mcpManager) {
          rl.pause();
          try {
            const argDefs = mcpPrompt.prompt.arguments ?? [];
            const promptArgs = Object.fromEntries(argDefs.map((a, i) => [a.name, rest[i] ?? ""]));
            const text = await mcpManager.getPromptText(mcpPrompt.server, mcpPrompt.prompt.name, promptArgs);
            await runTask(text);
          } catch (err) {
            console.log(`MCP prompt failed: ${(err as Error).message}`);
          } finally {
            rl.resume();
          }
          continue;
        }
        const skill = loadSkills(cwd).find((s) => s.name === cmd.slice(1));
        if (skill) {
          if (!skill.userInvocable) {
            console.log(`Skill ${cmd} is model-invoked only and cannot be run from the input.`);
            continue;
          }
          rl.pause();
          try {
            await runTask(buildSkillInvocationTask(skill, rest.join(" ")));
          } finally {
            rl.resume();
          }
          continue;
        }
      }
      rl.pause();
      try {
        await runTask(line);
      } finally {
        rl.resume();
      }
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(`\nBigO failed: ${(err as Error).message}`);
  process.exit(1);
});
