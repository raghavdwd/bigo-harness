# AI Harness v3 — Claude Code-style TUI (Ink)

Status: awaiting approval. Builds on `2026-12-11-ai-harness-design.md` (v1/v2).

## Intent

Replace the readline REPL with a Claude Code-inspired terminal UI (Ink/React):
streaming transcript, tool-call cards, inline diff permission prompts, a
persistent bottom input box with slash-command autocomplete, and a status bar.
The TUI is the demo surface for the resume; the agent core (loop, tools,
provider) stays unchanged underneath.

## Goals

- Inline (not fullscreen/alt-screen) layout like Claude Code: transcript
  scrolls in terminal scrollback, input box stays pinned at the bottom.
- Live streaming assistant text, tool cards (running → ✓/✗, result preview),
  colored diff previews at permission prompts.
- Keyboard-first input: editing keys, ↑/↓ history, `/` autocomplete,
  Ctrl-C cancels the current run (then exits when idle), Ctrl-D exits.
- Status bar: spinner + elapsed while running, model, token/cost totals,
  permission mode, session.
- Non-TTY stdin/stdout transparently falls back to the existing readline REPL;
  one-shot and `--print` modes are untouched.

## Non-goals (v3)

- Fullscreen alt-screen, mouse support, custom scroll regions.
- Markdown rendering of assistant text (plain wrapped text in v3).
- Real syntax highlighting (diff +/− coloring only).
- MCP, sub-agents, server mode (still roadmap).

## Approach (chosen)

**Ink + React.** Claude Code's own stack; declarative components ("transcript",
"tool card", "input box") map to the layout, and Ink handles re-render,
wrapping, and resize. Custom input component (not `ink-text-input`) so history
navigation and the slash menu behave Claude-like.

Rejected: hand-rolled ANSI renderer (weeks of resize/scroll/editing edge
cases; undermines shipping a demo) and blessed (dated, callback-heavy).

## Design

### Layout

```
┌ transcript (Ink <Static> for finished entries + live region) ─┐
│ ❯ user message                                                │
│ ● assistant streaming text…                                   │
│ ● ⎿ read_file main.js  ✓ (2.1s)                               │
│        1: function add…                                       │
│ ● ⎿ edit_file main.js  (diff preview, green +/red −)         │
├ input box (bordered, pinned) ─────────────────────────────────┤
│ ❯ fix the bug and run tests▌                                  │
│ / popup above box when typing "/"                             │
├ status bar ───────────────────────────────────────────────────┤
│ ⠋ Thinking… 3s   gpt-4o-mini · 4.9k tok · $0.0012 · ask mode │
└───────────────────────────────────────────────────────────────┘
```

### Architecture

```
src/tui/App.tsx          root: owns session/provider/model, launches runs
src/tui/state.ts         pure reducer: entries, streaming, pending permission,
                         usage, history, slash-menu derivation (unit-tested)
src/tui/useAgent.ts      hook: runs runAgent, bridges loop callbacks and the
                         PermissionFn (promise resolver) into reducer actions
src/tui/components/      Transcript, ToolCard, InputBox, StatusBar,
                         PermissionPrompt, Spinner(thread via isActive)
src/cli.ts               chooses TUI vs readline REPL vs one-shot
```

Completed entries render through `<Static>` so Ink doesn't re-render history
on every streamed token; only the streaming tail is dynamic.

### Loop/provider changes (small, targeted)

- `Provider.stream(..., signal?)`: external `AbortSignal` combined with the
  existing timeout controller in `OpenRouterProvider`; aborted = non-retryable.
- `runAgent` accepts `signal`, checks it between steps, returns
  `interrupted: true` in the result instead of throwing.
- `ToolContext.signal` threaded to `bash`, which kills the child on abort.
- `PermissionFn` gains the `preview` it already receives — the TUI renders it
  in a permission prompt component and resolves on `y`/`n` keypress.

### Input behavior

- Enter submits; ↑/↓ navigate history (or the slash menu when open);
  Tab/Enter accepts a completion; ←/→/Home/End move the cursor;
  Ctrl-U/K/W/A/E basic editing; Ctrl-C cancels run or exits; Ctrl-D exits.
- Slash commands unchanged semantically (`/help /model /tools /session
  /clear /exit`), now with autocomplete above the input box.

### Fallbacks & flags

- `--tui` forces the TUI; `--no-tui` forces the readline REPL.
- Default: TUI only when both stdin and stdout are TTYs; otherwise the old
  REPL (pipes/CI keep working — the v1/v2 tests are unaffected).
- `NO_COLOR` disables custom colors.

## Testing

- Reducer unit tests: streaming append, tool start/result lifecycle,
  permission pending/resolved, slash filtering, history navigation, interrupt.
- Component smoke tests with `ink-testing-library` (ToolCard, StatusBar,
  InputBox render expected text; permission prompt shows the diff).
- Existing suite (19 tests) must stay green; loop/provider changes covered by
  new abort tests (signal between steps, bash child killed).

## My calls (override any)

- Inline layout over fullscreen (scrollback-friendly, harder to get wrong).
- Custom input component over `ink-text-input`.
- No markdown rendering in v3; plain text with wrapping.
- TUI auto-falls back for non-TTY instead of erroring.

## Success criteria

1. `npm start` in a terminal opens the TUI; a real task streams, shows tool
   cards, diffs at the prompt, updates tokens/cost live.
2. Ctrl-C mid-run stops the agent (and any running shell command) cleanly.
3. Piped/one-shot usage (`--print`, scripts) behaves exactly as v2.
4. `npm test` green, including new TUI reducer/component tests.
