# Thinking Levels (`/thinking` + Ctrl+T) — Design

Status: approved (short-form design). Date: 2026-12-12.

## Intent

Let the user control how much reasoning effort the model spends per response — speed/cost vs. depth — without restarting: `/thinking <level>` in the TUI and REPL, Ctrl+T cycling in the TUI, `--thinking` flag / `BIGO_THINKING` env for one-shot runs, persisted in saved config like theme/permission mode.

Levels: `off | low | medium | high`. Default `off` sends no parameter at all (zero behavior change).

## Provider plumbing

There is no universal OpenAI-compatible field, so `ProviderDef.reasoningStyle` maps each catalog provider:

| Style | Body field | Providers |
|---|---|---|
| `openrouter` | `reasoning: {effort}` | OpenRouter |
| `effort` | `reasoning_effort` | OpenAI, Groq, Together, DeepSeek, Command Code |
| `none` | (nothing sent) | Mistral, Ollama, LM Studio, custom |

`OpenAICompatibleProvider` holds a mutable level (`setThinkingLevel`, optional on the `Provider` interface so test fakes are unaffected). Unknown/custom gateways that reject the field with 400/422 get the same self-healing treatment as `prompt_cache_key`: drop the field for that instance and retry; explicitly re-toggling re-enables. Unsupported (`none`) providers are reported honestly by `/thinking` instead of silently failing.

Subagents share the parent provider instance and inherit the level.

## State & surfaces

- `cli.ts` owns the current level: `--thinking` → `BIGO_THINKING` → saved `thinkingLevel` → `off`. Applied to every cached provider and to providers created later; persisted on change (`saveSelection`).
- TUI: Ctrl+T cycles (guarded like other global keys), `/thinking [level]` sets/shows, StatusBar shows `think:<level>` when not off, HELP and slash-command list updated.
- REPL: `/thinking [level]` for parity.

## Non-goals

Per-model capability detection, Anthropic-native thinking budgets (no native Anthropic provider in the catalog), `minimal`/`xhigh` levels (vocabularies differ per provider; off/low/medium/high is the portable set), separate subagent levels.

## Testing

Provider tests (fake fetch): both body styles, off = nothing sent, 400-drop-and-retry. Unit tests for parse/cycle and config persistence. TUI renders for the StatusBar indicator.
