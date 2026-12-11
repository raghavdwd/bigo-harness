# AI Harness — Design

Working name: `ai-harness` (rename anytime). Status: awaiting approval.

## Intent

A portfolio project for AI-engineer / backend interviews: a lean, from-scratch
coding-agent CLI in TypeScript/Node that performs real tasks in a repo.
The point is a finished, demoable system the author can explain line-by-line —
agent loop, tool calling, streaming, permissions, session persistence, tests —
not a clone of OpenCode's full surface.

## Goals

- Real coding agent: explore a project, edit/create files, run shell commands.
- Own agent loop over OpenRouter (OpenAI-compatible API), streamed responses.
- Minimal dependencies, so the design story is the author's, not a framework's.
- Safe by default: path confinement to the working directory, permission
  prompts for writes/shell, validated tool inputs, truncated tool output.
- Interview-ready packaging: architecture README, tests with a mock provider
  (no live API in CI), and a repeatable demo script.

## Non-goals (v1)

- Web UI, rich TUI, sub-agents, MCP, plugins.
- Multi-user server / auth.
- RAG/embeddings, automatic git commits, Windows support.

## Anti-goals

- Framework magic (LangChain/AI SDK) hiding the loop — weakens the story.
- Unfinished sprawl: a half-clone of OpenCode demonstrates worse than a
  finished lean agent.
- Unsafe defaults: no unrestricted shell without explicit `--yes`.

## Constraints (decided)

- Language/runtime: TypeScript, Node >= 20, ESM.
- Provider: OpenRouter via `fetch`, `/chat/completions`, SSE streaming parsed
  by hand. Model configurable via env/flag; cheap default for demos.
- Interface: CLI only — interactive REPL plus one-shot mode.
- Agent must perform real tasks (read/edit/write/bash), not chat-only.

## Approaches considered

1. **Lean core from scratch (chosen).** Own loop, tools, permissions,
   persistence. ~1,000–1,500 lines. Slower first version; strongest
   interview signal because nothing is hidden.
2. Framework-backed (Vercel AI SDK / Mastra / LangGraph). Faster polish,
   but the interview becomes about the framework.
3. Mini-OpenCode clone (TUI, server/client, sub-agents, MCP). Most
   impressive if finished; months of work, high unfinished risk.

## Design

### Agent loop

```
messages -> stream model -> text and/or tool_calls
  -> no tool_calls: done
  -> execute tools sequentially -> append tool results -> loop
```

- Stop conditions: no tool calls, or max steps (default 25). Tool errors are
  returned to the model as observations instead of crashing.
- Streaming: parse OpenRouter SSE deltas, print text live, accumulate
  tool-call arguments across chunks before executing.

### Tools (v1)

All inputs validated with Zod; all paths confined to the working directory
(reject `..` escapes and absolute paths outside it, symlinks resolved).

| Tool | Behavior |
|---|---|
| `read_file` | Read file, line-truncated output |
| `list_files` | Glob/walk the project tree (depth-limited) |
| `grep` | Search contents (`rg` if present, else walk) |
| `write_file` | Create/overwrite file — permission required |
| `edit_file` | Exact-string replace, must match exactly once — permission required |
| `bash` | Run command with timeout, output truncated — permission required |

Read-only tools run without prompting. Write/bash tools prompt
`allow? [y/N]` in REPL mode; `--yes` allows all (for demos/CI).

### CLI

- `ai-harness` — interactive REPL (`/help`, `/model`, `/clear`, `/tools`, `/exit`).
- `ai-harness "fix the failing test"` — one-shot task.
- `ai-harness --print "..."` — non-interactive, machine-readable output.
- `--model <id>`, `--resume`, `--session <id>`, `--max-steps <n>`.
- System prompt includes cwd, shallow tree, and `AGENTS.md`/`README.md` if present.

### Sessions

JSONL files under `~/.ai-harness/sessions/<id>.jsonl`: each line a message or
tool event, so sessions are inspectable with `tail`/`jq`. `--resume` replays
the last session into context. (SQLite is a possible later migration.)

### Structure

```
src/cli.ts            entrypoint, REPL, arg parsing
src/agent/loop.ts     the agent loop
src/agent/provider.ts OpenRouter streaming client
src/agent/types.ts    Message, ToolCall, ToolResult types
src/tools/            registry + one file per tool
src/permissions.ts    prompt/allow logic
src/session.ts        JSONL session store
src/prompt.ts         system prompt assembly
tests/                unit + mock-provider loop tests
```

### Testing

- Unit: path safety, edit exact-match, SSE parser, output truncation.
- Loop test with a fake provider returning scripted tool calls — an agent
  creates a file in a temp dir end-to-end, no API key needed.
- Live OpenRouter run is manual/demo only, never in CI.

### Portfolio packaging

- README: what/why, architecture diagram, loop walkthrough, safety model,
  demo commands, limitations, roadmap.
- Demo script (recorded after v1 works): explore repo → make a change →
  run tests via bash, all under permission prompts.

## Success criteria

1. Live demo: agent explores an unfamiliar repo, makes a real code change,
   runs the tests — with permissions visible.
2. `npm test` passes with no API key.
3. The author can explain the loop, streaming, tool safety, and failure
   handling in an interview without hand-waving.

## My calls (override any of these)

- Minimal deps: `zod` at runtime; `typescript`, `tsx`, `vitest` in dev.
- JSONL sessions instead of SQLite for v1 (zero native deps, inspectable).
- Cheap default model (e.g. `openai/gpt-4o-mini` via OpenRouter), fully configurable.
- Max 25 steps per task; tool output truncated (~20k chars).
- Project name is a placeholder.

## Left to the builder

- Exact module boundaries, error message wording, REPL polish details.
- Whether `grep` shells out to `rg` or walks in pure JS (implement both:
  `rg` preferred, fallback walk).
