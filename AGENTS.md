# BigO Harness (`bigo`) — agent notes

## Project overview

BigO Harness is a from-scratch, bounded coding-agent CLI in TypeScript/Node — no
agent framework. It streams from any OpenAI-compatible provider, calls real tools
(read/write/edit/search/shell) inside the current project, and asks permission
(with a diff preview) before anything destructive. Built as a portfolio project
for AI-engineer/backend interviews; named for its bounds (max steps, max cost,
timeouts).

## Tech stack

- TypeScript (ESM, `"type": "module"`), NodeNext modules, `strict: true`
  (`tsconfig.json`: target ES2022, `jsx: react-jsx`, outDir `dist/`, rootDir `src/`)
- Runtime deps (`package.json`): `ink` ^8 + `react` ^19 (TUI), `zod` ^3 (tool-arg
  schemas), `string-width`, `wrap-ansi`
- Dev deps: `typescript` ^5.7, `tsx` ^4 (run TS directly), `vitest` ^2.1.8,
  `@types/node` ^22, `@types/react` ^19
- No database or native deps: sessions are JSONL files, path walking is pure JS
  (with an `rg` fast path for grep when available)

## Commands

Copied from `package.json` scripts and `README.md`:

```bash
npm install                  # install deps
npm start -- "your task"     # one-shot run via tsx src/cli.ts (needs a provider API key, e.g. OPENROUTER_API_KEY — see .env.example)
npm run dev                  # tsx watch src/cli.ts
npm run build                # tsc → dist/ (the `bigo` bin points at ./dist/cli.js)
npm test                     # vitest run
npm run typecheck            # tsc --noEmit
```

There is no lint or format script/config in the repo — match existing style by hand.

## Architecture

Entry point is `src/cli.ts`: parses args, reads env/selection, builds the provider
and system prompt, then either runs one task, a readline REPL, or the Ink TUI
(`--tui` / `--no-tui` / `--inline`).

- `src/agent/loop.ts` — `runAgent()`: stream model → execute tool calls → feed
  results back, until plain-text answer, step/cost budget, or abort signal.
  Validates args (zod), gets a per-tool preview, asks permission, then executes.
  Tool failures return as observation strings so the model can recover.
- `src/agent/types.ts` — the small `Provider` interface (`stream(...)`) plus
  `Message`/`ToolCall`/`Usage` types. The loop depends only on this interface,
  which is what makes fake-provider tests possible.
- `src/agent/provider.ts` — `OpenAICompatibleProvider`: hand-written SSE client
  + `StreamAssembler` (accumulates fragmented text/tool calls, normalizes
  usage/cached-token fields across providers, retry/timeout handling).
- `src/providers/registry.ts` — provider catalog (OpenRouter, OpenAI, Command
  Code, Groq, Together, DeepSeek, Mistral, Ollama, LM Studio, plus a custom
  OpenAI-compatible endpoint via `BIGO_BASE_URL`); all use the one provider class.
- `src/tools/` — every tool is a `ToolSpec` in `src/tools/registry.ts`
  (zod `schema`, JSON `parameters`, `execute`, optional `preview`,
  `requiresPermission`, `parallelSafe`): `files.ts` (read/list/grep/write/edit/multi-edit),
  `bash.ts`, `diagnostics.ts` (`tsc --noEmit`), `web.ts` (`web_search`, via Exa), `ask.ts` (`ask_question`),
  `delegate.ts` (subagents), `skill.ts`, `todo.ts` (session checklist; core state
  in `src/todo.ts`, main-agent only, replayed from the session transcript on
  resume). `paths.ts` confines file tools to cwd;
  `diff.ts` builds permission diffs.
- `src/permissions.ts` — modes `ask | accept-edits | yolo | plan`, bash allowlist;
  `yolo` is session-only and never persisted.
- `src/session.ts` — JSONL session store (append-only; context compaction writes
  checkpoints, full text stays on disk). State lives under `$BIGO_HOME` or
  `~/.bigo` (`config.json`, `sessions/`, `credentials.json` 0600, project memory).
- `src/checkpoint.ts` + `src/rewind.ts` — per-turn file checkpoints: before the
  first mutating tool of a turn (after permission; subagents capture into the
  parent turn via the loop callback) shadow-copies`write_file`/`edit_file`
  targets (bash: bounded tree snapshot) to `sessions/<id>/checkpoints/`.
  `/rewind` lists, `/rewind <n>` / `/undo` restore files + truncate context
  (append-only `rewind` session event) and prune later checkpoints.
- `src/prompt.ts` — system prompt assembly + `AGENTS.md` discovery (global
  `~/.agents/AGENTS.md` and `$BIGO_HOME/AGENTS.md`, then git-root → cwd, deduped
  by realpath). `src/init.ts` builds the task behind `--init` / `/init`.
- `src/subagents/` — `explore` (read-only) and `general` builtins plus
  frontmatter-defined agents; only depth-0 agents can delegate (depth is capped).
- `src/skills/registry.ts` — `SKILL.md` skills (global + project), frontmatter
  `allowed-tools` mapped to real tool names.
- `src/learning/` — optional self-learning (`BIGO_LEARNING=1`): per-project
  memory index (`MEMORY.md` under the state home), episodes, lesson distillation
  into skills, evals, model routing suggestions.
- `src/tui/` — Ink/React UI: `App.tsx` root, `state.ts` pure reducer (unit-tested),
  `useAgent.ts` bridges loop callbacks/permissions to state, `Transcript.tsx`,
  `InputBox.tsx`, `StatusBar.tsx`, `ModelPicker.tsx`, themes.
- `src/config/` — `constants.ts` (all tunables: step/timeout/retry limits, char
  budgets, colors), `env.ts` (the one typed `readEnv()` + `ENV_KEYS` +
  `SECRET_ENV_KEYS`), `userConfig.ts`, `credentials.ts`.
- `tests/` — Vitest suites mirroring modules (`loop`, `tools`, `provider`,
  `session`, `permissions`, `config`, `tui`, `subagents`, `learning`, …).

Loop safeguards worth knowing: doom-loop guard (3rd identical consecutive call is
blocked and fed back as an error), context compaction of old tool results past
`CONTEXT_BUDGET_CHARS` (in-memory copy only), read-before-edit enforcement, and
step-limit continuation prompt. Parallel-safe tools (reads, web, delegate) run
concurrently in batches; mutating tools stay sequential and in order.

## Code style

Observed in the code — follow it:

- ESM + NodeNext: relative imports carry the `.js` extension even for `.ts`
  sources (e.g. `import { runAgent } from "./agent/loop.js"`).
- 2-space indent, double quotes, semicolons; no formatter config exists.
- `camelCase` functions/vars, `PascalCase` types/components/`ToolSpec` consts
  (tool consts are named by capability, e.g. `readFile`, with `name: "read_file"`),
  `UPPER_SNAKE_CASE` constants — tunables go in `src/config/constants.ts`, env
  reads go through `src/config/env.ts`, not ad-hoc `process.env` access.
- Tool output is bounded: pass through `truncate()` (`src/util.ts`) /
  `MAX_TOOL_OUTPUT_CHARS` so results never blow the context budget.
- Errors inside tools/loop become observation strings (see `formatInvalidArgs`
  in `loop.ts` for human-readable Zod errors), not exceptions escaping `runAgent`.
- Comments are sparse: short JSDoc on exported/core functions, single-line
  comments only where the code is non-obvious. Don't sprinkle narration comments.

## Testing

- Run with `npm test` (`vitest run`); no vitest config file — defaults apply.
- Tests live in `tests/*.test.ts(x)`, use `describe/it/expect` from `vitest`,
  and create temp dirs via `fs.mkdtempSync(os.tmpdir())` in `beforeEach` /
  `rmSync` in `afterEach` (never touch the repo tree; see `tests/tools.test.ts`).
- The loop is tested end-to-end with a scripted `FakeProvider` implementing the
  `Provider` interface (`tests/loop.test.ts`) — no API key, no network. Extend
  that pattern for loop changes instead of hitting a real provider.
- `npm run typecheck` only covers `src/` (`tsconfig` `include: ["src"]`), so
  test files are transpiled by vitest/tsx but not typechecked.

## Gotchas

- Legacy names still work and must keep working: `AI_HARNESS_*` env vars are
  aliases of `BIGO_*` (`src/config/env.ts` `ENV_KEYS.legacy`), and a populated
  legacy state dir (`~/.ai-harness`, `.bigo` fallback in `constants.ts`) is
  reused. New code should use the `BIGO_*` names.
- File tools are confined by `resolveWithin` (`src/tools/paths.ts`): `..`,
  absolute paths outside cwd, and symlink escapes (including symlinks to
  not-yet-existing targets, via nearest-ancestor realpath) are rejected. The
  `bash` tool is the exception — it runs in cwd with secret env vars stripped
  (`SECRET_ENV_KEYS`) and still needs permission per mode.
- `edit_file` requires exactly one match and (when `readFiles` is wired) reading
  the file first in the session; the loop enforces this before permission.
- Permission previews come from each tool's `preview()` and are best-effort:
  if preview throws, execution still runs and surfaces the real error
  (`executeToolCall` in `loop.ts`).
- `dist/` and `node_modules/` are gitignored; `npm run build` is required before
  the packaged `bigo` bin works, but `npm start`/`npm run dev` run TS directly.
- Sessions/images: sending images requires a saved session (loop throws
  otherwise); image attachments are stored via the session store.
- One stray `eslint-disable` comment exists (`src/tui/ModelPicker.tsx`) despite
  there being no ESLint setup — don't add lint tooling without being asked.
