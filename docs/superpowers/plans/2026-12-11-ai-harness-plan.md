# AI Harness — Implementation Plan

Source design: `docs/superpowers/specs/2026-12-11-ai-harness-design.md` (approved).

## Steps

1. Scaffold: `package.json` (ESM, `tsx`/`typescript`/`vitest`/`zod`), `tsconfig.json`, `.gitignore`.
2. Core types + tool registry types (`src/agent/types.ts`).
3. OpenRouter provider (`src/agent/provider.ts`): SSE streaming, tool-call assembly, injectable `fetch` for tests.
4. Tools (`src/tools/`): path safety, `read_file`, `list_files`, `grep`, `write_file`, `edit_file`, `bash`; Zod schemas; output truncation.
5. Permissions (`src/permissions.ts`): read-only auto-allow, writes/bash prompt, `--yes` bypass.
6. Session store (`src/session.ts`): JSONL append/load under `~/.ai-harness/sessions/` (env override for tests).
7. System prompt (`src/prompt.ts`): cwd, shallow tree, AGENTS.md/README context.
8. Agent loop (`src/agent/loop.ts`): stream → tools → feed back; max steps; tool errors returned to model; usage totals; session recording.
9. CLI (`src/cli.ts`): REPL + slash commands, one-shot, `--print`, `--model`, `--yes`, `--resume`, `--session`, `--max-steps`.
10. Tests: path safety, file tools, SSE assembly, truncation, end-to-end loop with a fake provider in a temp dir (no API key).
11. README: architecture, safety model, usage, limitations, roadmap. Verify `npm test` + `npm run typecheck`.
