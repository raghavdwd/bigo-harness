# ai-harness

A lean coding-agent CLI built from scratch in TypeScript/Node — no agent framework. It streams from OpenRouter, calls real tools (read/write/edit/search/shell) inside the current project, and asks permission before anything destructive.

Built as a portfolio project for AI-engineer/backend interviews: the interesting parts (agent loop, SSE streaming, tool safety, permissions, sessions, tests) are all hand-written and explained below.

## Quick start

```bash
npm install
export OPENROUTER_API_KEY=sk-or-...        # https://openrouter.ai/keys
export AI_HARNESS_MODEL=openai/gpt-4o-mini # optional, this is the default

npm start -- "explore this repo and tell me how the tests are laid out"
npm start                                  # interactive REPL (/help, /exit)
npm test                                   # no API key needed
```

## How it works

```
you ──► CLI (REPL / one-shot)
          │
          ▼
      agent loop ──stream──► OpenRouter (/chat/completions, SSE)
          ▲                        │
          │ tool results           │ text deltas + fragmented tool calls
          │                        ▼
      execute tools ◄── assemble tool calls, validate args (Zod)
          │
          ├─ read_file / list_files / grep     (auto-allowed)
          └─ write_file / edit_file / bash     (permission prompt, or --yes)
```

1. **Stream** the model (`src/agent/provider.ts`). SSE deltas arrive as text fragments and tool-call fragments; `StreamAssembler` stitches tool-call arguments back together across chunks.
2. **Execute** any tool calls (`src/agent/loop.ts`). Invalid JSON, unknown tools, permission denials, and tool errors are all returned to the model as observations — the loop never crashes on a bad call, so the model can recover.
3. **Feed back** tool results and repeat, up to `--max-steps` (default 25). Plain-text answer = done.
4. **Persist** every message/tool event to a JSONL session (`~/.ai-harness/sessions/<id>.jsonl`), so `--resume` can replay context and you can inspect a session with `tail`/`jq`.

### Safety model

- **Path confinement:** every file tool resolves paths inside the working directory and rejects `..` escapes, absolute paths outside it, *and symlink escapes* (nearest existing ancestor is `realpath`'d).
- **Permissions with diffs:** reads/search are auto-allowed; writes/edits show a unified diff preview (`src/tools/diff.ts`, hand-rolled LCS diff) and shell commands show the exact command, then prompt `[y/N]` unless `--yes` is passed. Denied calls become tool errors the model sees.
- **Validated inputs:** each tool has a Zod schema; arguments are parsed before execution.
- **Blast-radius limits:** tool output truncated (~20k chars), `bash` has a timeout and runs without API-key env vars in its environment.
- **`edit_file` is exact-match:** `oldString` must occur exactly once, so edits can't silently hit the wrong spot.

### Cost & reliability (v2)

- **Cost accounting:** per-step token usage is summed per task, and spend is estimated from reported `usage.cost` or OpenRouter per-token pricing (`GET /models`, cached). `--max-cost <usd>` stops the loop *before* executing pending tool calls once the budget is exceeded.
- **Retries with backoff:** 429/5xx/network failures retry with exponential backoff; 4xx (except 429) fail fast. Retries never happen once output has streamed to you, so text is never duplicated.
- **Timeouts & fallback:** each request has a deadline (`--timeout <sec>`, abort-based), and `--fallback-model` switches models after the primary exhausts its retries.

## Tools

| Tool | Permission | Notes |
|---|---|---|
| `read_file` | — | line numbers, `offset`/`limit` paging |
| `list_files` | — | depth-limited walk, skips `node_modules/.git/dist` |
| `grep` | — | `rg` fast path when available, pure-JS fallback; 100-match cap |
| `write_file` | ✓ | creates parent dirs; unified-diff preview at prompt |
| `edit_file` | ✓ | exact-once string replace; unified-diff preview at prompt |
| `bash` | ✓ | `bash -c`, timeout (default 60s), output truncated |

## CLI

```
ai-harness                      interactive REPL
ai-harness "<task>"             one-shot task
ai-harness --print "<task>"     stdout = model's text only (tools → stderr)
  --model <id>                  OpenRouter model id
  --yes                         auto-allow write/bash tools
  --max-steps <n>               step cap per task (default 25)
  --max-cost <usd>              stop when estimated spend exceeds budget
  --fallback-model <id>         fallback if the primary model fails
  --timeout <sec> / --retries <n>  per-request deadline / retry count
  --session <id> / --resume     session selection
```

REPL commands: `/help`, `/model [id]`, `/tools`, `/session`, `/clear`, `/exit`.
System prompt includes the cwd, a shallow file tree, and `AGENTS.md`/`README.md` when present.

## Project structure

```
src/cli.ts              entrypoint: args, REPL, slash commands
src/agent/loop.ts       the agent loop
src/agent/provider.ts   OpenRouter SSE client + StreamAssembler
src/agent/types.ts      Message / ToolCall / Provider interface
src/tools/registry.ts   tool specs + OpenAI tool definitions
src/tools/files.ts      read/list/grep/write/edit
src/tools/bash.ts       shell tool (timeout, secret-stripped env)
src/tools/paths.ts      path confinement + walking
src/tools/diff.ts       unified-diff preview generation
src/permissions.ts      prompt/auto-allow policy
src/session.ts          JSONL session store
src/prompt.ts           system-prompt assembly
tests/                  units + mock-provider end-to-end loop test
```

The loop depends only on the small `Provider` interface (`types.ts`), which is what makes the end-to-end test possible with a fake model — no API key, no network, deterministic.

## Testing

```bash
npm test            # vitest: path safety (incl. symlink escape), file tools,
                    # SSE assembly, session store, and the full agent loop
                    # driven by a scripted fake provider in a temp dir
npm run typecheck
```

## Design choices worth talking about in an interview

- **Why no framework?** LangChain/AI SDK would ship faster, but the loop is the product here. ~1 dependency (`zod`) at runtime; everything else is Node built-ins.
- **Why JSONL sessions?** Zero native deps, human-inspectable, trivially append-only. SQLite is the obvious later step if querying matters.
- **Why `rg` with a JS fallback?** Speed on big repos when `rg` exists; deterministic pure-JS walker in CI/minimal environments. `rg` is invoked via `execFile` (no shell), and its exit-1 (no matches) vs exit-2 (bad regex) semantics are handled separately.
- **Why preview-before-permission from a separate `preview()` per tool?** The loop validates args, asks the tool for a human-readable preview of *that exact change*, and only then prompts — so what you approve is what executes, and read-only tools never pay the cost.
- **Failure handling:** every failure mode in tool execution is an observation, not an exception out of the loop. The model is part of the error-recovery path.

## Limitations / roadmap

Still intentionally excluded: rich TUI, sub-agents, MCP/plugins, a server mode, Windows support. Natural v3 candidates: MCP client support for external tools, an `explore` sub-agent, per-step live cost display in the REPL, and SQLite sessions if querying matters.

## License

MIT
