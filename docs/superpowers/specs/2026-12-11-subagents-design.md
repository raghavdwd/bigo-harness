# BigO Subagents — Design & Plan

Status: implemented (Phase 1+2), following the approved decisions: background mutating agents restricted to read-only; custom markdown agents and TUI cards included.

## Intent

Let the parent agent (`delegate` tool) spawn specialized subagents in
parallel — mainly in the background — so exploration/research happens in
isolated contexts and only distilled results return to the main conversation.
The parent stays the orchestrator and owns the final answer.

## Research inspiration

- **Claude Code subagents** (https://code.claude.com/docs/en/sub-agents):
  isolated context per subagent, custom markdown agents in
  `.claude/agents/` (frontmatter: description, tools, model, background,
  maxTurns, worktree isolation), built-ins Explore/Plan/general-purpose,
  background-by-default in interactive sessions, permission prompts surfaced
  in the main session naming the subagent, completion notifications in later
  turns, depth/tool restrictions for background runs.
- **OpenCode subagents** (https://opencode.ai/docs/agents/,
  https://opencode.ai/docs/tools/): always-background child sessions,
  call returns a sessionID immediately, parent gets a report when the child
  goes idle and can continue the same child by ID, built-ins `explore`
  (read-only) and `general` (broad tools, cannot spawn), nesting depth 1,
  markdown agents in `~/.config/opencode/agents/` + `.opencode/agents/`
  with description/mode/model/permissions, body as system prompt.
- **OpenAI Agents SDK orchestration**
  (https://developers.openai.com/api/docs/guides/agents/orchestration):
  *agents as tools* (manager keeps control, specialists are bounded calls)
  vs *handoffs* (specialist takes over the conversation). BigO wants the
  manager pattern — the parent must synthesize and stay user-facing.
- **Anthropic multi-agent research**
  (https://www.anthropic.com/engineering/multi-agent-research-system):
  orchestrator fans out 3–5 parallel subagents with clear objectives/output
  formats/boundaries, each returns distilled findings; scale prompts
  explicitly (early agents spawned 50 subagents on simple queries); expect
  materially higher token use, so gate delegation to genuinely parallel or
  context-heavy side tasks.

## Goals

- `delegate` tool: `{ subagent_type, description, prompt, background? }`.
- Built-in `explore` (read-only: read/list/grep/web_search) and `general`
  (all tools except `delegate`) subagents.
- Background execution by default where safe; multiple delegates per turn
  run concurrently; results delivered as `<task_notification>` messages the
  parent can react to mid-turn or at the start of the next turn.
- Fresh isolated context per child: own system prompt (agent definition +
  project instructions), only the delegation prompt crosses over.
- Custom agents from markdown files (`.bigo/agents/*.md` project,
  `~/.bigo/agents/*.md` global) with frontmatter
  `description, tools, provider, model, maxSteps, background`.
- TUI: subagent cards (running ✓/✗, type, description, elapsed), permission
  prompts naming the asking subagent.
- Hard guardrails: nesting depth 1 (children cannot delegate), max 3
  concurrent background tasks, per-agent `maxSteps`, background tasks are
  read-only in v1 (see policy below).

## Non-goals (v1)

- Handoffs (specialist taking over the main conversation).
- Persistent teammate processes / shared task queues (agent teams).
- Git-worktree isolation for parallel mutating agents (phase 3).
- Resuming a child by task_id, cross-restart background persistence (phase 3).
- Subagents spawning subagents.

## Permission policy (proposed)

| | Foreground | Background (v1) |
|---|---|---|
| `explore` / read-only customs | tools as defined | tools as defined |
| `general` / mutating customs | parent permission mode applies; prompts surface in main UI naming the subagent | **restricted to read-only subset**, ack notes withheld tools |
| `plan` mode (parent) | child mutating calls denied via inherited mode | same (deny) |

Rationale: parallel background writers would race on prompts and files;
read-only background is the safe 90% case (research/exploration/review).

## Architecture

```
parent loop ── delegate tool ──► SubagentManager ──► child runAgent()
                                    │                     │ fresh messages
                                    │                     │ filtered tools
                     spawn (bg) ◄───┤                     │ depth=1
                     run (fg) ─────►│◄── result text ──────┘
                                    │
                     notifications queue ──► injected into parent loop
                     (between steps)        between turns (next run)
                     events ──► TUI subagent cards / CLI stderr logs
```

### New modules

- `src/subagents/registry.ts` — `SubagentDef`, built-ins, markdown loader
  (frontmatter parser without a YAML dep: `key: value`, lists, body =
  system prompt), precedence project > global > built-in.
- `src/subagents/manager.ts` — `SubagentManager`: task registry
  (`spawnBackground`, `runForeground`, `cancel`, `list`,
  `drainNotifications`, caps, per-task timeout/abort linked to parent
  signal), builds child system prompts, maps child `runAgent` results.
- `src/tools/delegate.ts` — the `delegate` tool (validates type against
  registry, reads spawn context from `ToolContext`).
- `src/agent/loop.ts` — options `allowedTools`, `agentDepth`,
  `subagentManager`, `getProvider`, `permissionMode`, `onSubagentEvent`;
  parallel execution of consecutive parallel-safe tool calls
  (`delegate`, reads, grep, web_search) via `Promise.all` preserving result
  order; mutating tools stay sequential; notification draining at step top.
- `src/tools/registry.ts` — `ToolContext` gains parent spawn context;
  `ToolSpec.parallelSafe`; `getToolDefinitions(allowedTools?)`.
- `src/agent/types.ts` — `PermissionRequest.subagent?`, `RunAgentResult.messages`.
- `src/prompt.ts` — “Available subagents” section (id + description + tools)
  so the model can choose.
- `src/tui/state.ts` — `subagent` entry kind + `subagent_start/done`
  actions; `suppress delegate tool card` in runner (subagent card replaces it).
- `src/tui/useAgent.ts` — owns a singleton manager per TUI session;
  pending notifications from a finished turn are persisted as messages and
  prepended to the next run; Ctrl+C aborts children too.
- `src/cli.ts` — builds the manager (shared by one-shot/REPL/TUI), stderr
  `[subagent …]` logs in REPL/one-shot, `--no-subagents` opt-out flag.

### Execution semantics

- Foreground: `delegate` awaits the child; tool result = child final text
  (truncated, with status header). Parent does not see child tool calls.
- Background: `delegate` returns immediately
  (`Background subagent <id> (<type>) started…`); completion is delivered as
  a `<task_notification id type status>result</task_notification>` user
  message — mid-turn if the parent is still looping, else at the next turn
  (persisted to the session file first).
- Child context: system = buildSystemPrompt(cwd, child permissionMode) +
  agent definition body + “return a concise summary” format guidance;
  task = delegation prompt only. No parent history (except the prompt).
- Caps: depth 1, ≤3 concurrent background, child `maxSteps` (explore 12,
  general 25), per-task timeout, result truncation (~8k in notifications).
- Prompt guidance to the parent model: delegate only independent,
  side-castable work; batch independent delegates in one turn; give each
  child objective + output format + boundaries (Anthropic’s lessons).

## Phased implementation

1. **Core (no UI polish):** registry + built-ins, manager, `delegate` tool,
   loop filtering/parallel batches/notifications, CLI + REPL logs, unit &
   mock-provider integration tests.
2. **Custom agents + TUI:** markdown agent files, subagent cards, pending
   notification injection across turns, `/tasks` list/cancel command,
   permission prompts naming the subagent. PTY tests (two background
   explores in parallel via mock provider; foreground general edit).
3. **Later:** resume child by task_id, worktree isolation for parallel
   mutating agents, background `general` with queued prompts, persistent
   task records across restarts.

## Testing plan

- Registry: loader precedence, frontmatter parsing, built-ins.
- Manager: caps, background restriction error/subset, cancel, timeout,
  notification drain, depth enforcement.
- Loop: parallel delegate timing (two 300ms children < 500ms total),
  allowed-tools filtering, notification injection mid-turn and next-turn.
- PTY (mock OpenAI server): parent delegates two explores in background,
  continues working, receives notifications, synthesizes final answer.

## Risks

- Token/cost explosion → caps, maxSteps, prompt guidance, cost budget
  (`--max-cost` should account child usage — sum child usage into parent
  result usage where feasible).
- Duplicate/conflicting work → prompt guidance + read-only background.
- Prompt spam from many background completions → coalesce notifications
  per turn.

## Open decisions for you

1. Background default: `background: true` unless the model sets false
   (OpenCode-style), with foreground available for result-dependent work?
2. Background mutating agents: auto-restrict to read-only subset
   (recommended) vs hard error telling the model to use foreground?
3. Scope now: Phase 1+2 together (custom agents + TUI cards), or core first?
