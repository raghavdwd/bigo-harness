# BigO Harness

**BigO** — named for its bounds: max steps, max cost, timeouts. A coding-agent CLI built from scratch in TypeScript/Node — no agent framework. It streams from any OpenAI-compatible provider, calls real tools (read/write/edit/search/shell) inside the current project, and asks permission (with a diff preview) before anything destructive. Command: `bigo`.

Built as a portfolio project for AI-engineer/backend interviews: the interesting parts (agent loop, SSE streaming, tool safety, permissions, sessions, tests) are all hand-written and explained below.

## Quick start

Install with Node.js 22 or newer:

```bash
npm install -g bigo-harness@latest
bigo
```

Starting with 0.27.0, run `bigo update` from your shell to install the latest published npm release globally.

From a source checkout:

```bash
npm install
export OPENROUTER_API_KEY=sk-or-...        # https://openrouter.ai/keys
export BIGO_MODEL=openai/gpt-4o-mini # optional (provider default otherwise)
# Legacy AI_HARNESS_* env names and ~/.ai-harness state are still accepted.

npm start -- "explore this repo and tell me how the tests are laid out"
npm start                                  # interactive TUI (Claude Code-style)
npm start -- --no-tui                      # plain readline REPL instead
npm test                                   # no API key needed
```

## Agent Client Protocol (ACP)

Build BigO with `npm run build`, then configure an ACP client such as Zed to launch `bigo --acp`. A custom agent entry in Zed's settings can look like this.

```json
{
  "agent_servers": {
    "BigO": {
      "type": "custom",
      "command": "bigo",
      "args": ["--acp"]
    }
  }
}
```

If the editor cannot find `bigo`, supply its absolute path. From a source checkout, you can instead set the command to `node` and the arguments to `["/absolute/path/to/bigo-harness/dist/cli.js", "--acp"]`.

BigO uses its saved provider credentials or the environment of the client process. Add `--provider` and `--model` to the agent arguments to override the defaults. For the ChatGPT provider, run `bigo --chatgpt-login` from a terminal first.
ACP clients with a model picker can select from the active provider's models for each session.

ACP sessions start in **Ask** mode. The editor handles approvals and displays tool output. Each session uses the workspace directory supplied by the client. BigO supports streaming replies, text and image prompts, resource links, cancellation, and client-supplied stdio MCP servers. Use `--no-mcp` to disable MCP in that process. Reopening saved sessions through ACP is currently unavailable.

## TUI (v3)

In a terminal, the Ink TUI opens with a five-row BIGO wordmark and the current project name. Narrow terminals show a compact mark. Type `/` for the command menu or `/help` for the keyboard reference. BigO uses the **alternate screen buffer** by default. Scroll through the transcript with the **mouse wheel**, **PageUp/PageDown**, or **Ctrl+↑/Ctrl+↓** (Shift+↑/↓ also works). To copy text with your mouse, run **`/mouse off`** — BigO stops reporting mouse events to itself so your terminal's native drag-selection works again (then copy with your terminal's shortcut, e.g. Ctrl+Shift+C; many terminals also allow Shift+drag selection while reporting stays on). `/mouse on` restores wheel scrolling; in `--inline` mode selection always works natively. The transcript stays where you scrolled while a reply streams and follows new output again when you return to the bottom. Exit with Ctrl+C or `/exit` to restore your shell. For native terminal scrollback, use `--inline` or `BIGO_ALT_SCREEN=0`.

- **Transcript** — fullscreen mode shows a slice of rendered rows, including inside long replies. In inline mode, finished entries go into terminal scrollback, with the current turn rendered live below. Assistant text is rendered as Markdown by a hand-rolled Ink renderer (`src/tui/markdown.tsx`): headings, bold/italic/code/strikethrough, fenced blocks, lists incl. task items, blockquotes, rules, pipe tables, and links — tolerant of streaming fragments (unclosed fences, partial emphasis).
- **Transcript search** — press **Ctrl+F** to find text in the current conversation, including collapsed tool results. Use **↑/↓** to move between matching lines, **Enter** to open one, or **Esc** to return to your draft. Fullscreen jumps to the match and expands its tool card. Inline mode shows the opened match below the transcript.
- **Markdown tables** — long cells wrap inside their own columns. On narrow terminals, wide tables stack the cells under their column labels.
- **Input box** — bordered box pinned at the bottom with a `❯` prompt, full cursor editing (←/→, Home/End, Ctrl-U/K/W/A/E), ↑/↓ history, and a `/` autocomplete menu (↑/↓ + Tab/Enter).
- **Multiline drafts** — **Shift+Enter** inserts a line break and **Enter** sends. Use **Ctrl+J** on terminals that send Shift+Enter and Enter the same way. Pasted text keeps its line breaks and indentation. Use ↑/↓ to move between draft lines and to browse history at the first or last line.
- **File mentions** — type `@auth` in a message to find project files. Use **↑/↓** to select and **Tab** or **Enter** to insert the path. Add `:40-85` or `:40` to point to a range or a single line. Paths with spaces are quoted automatically. The **Files** row previews the references in the draft. BigO sends the paths in your message and reads the files through its usual tools.
- **Image paste on Linux** — copy an image, then press **Ctrl+V** to attach it. Press **Esc** to remove the latest attachment or **Enter** to send with optional text. BigO reads PNG, JPEG, and WebP through `wl-paste` on Wayland or `xclip` on X11. Each image can be up to 5 MiB. A request can carry up to 8 images and 10 MiB of image data. Images are saved privately alongside the session and sent to the selected vision-capable model again as follow-up context when you resume.
- **Follow-up suggestion** — after each response, a ghost suggestion (predicted next message, generated in the background) appears in the empty input. Press **Tab**, Right-arrow, or End to accept it, or Esc to dismiss. Disable with `--no-suggestions` or `BIGO_SUGGESTIONS=0`.
- **Status bar** — spinner + elapsed while running, model, cumulative tokens/cost, permission mode.
- **Exit summary** — when you leave the TUI, BigO prints the active session’s first prompt and its `bigo --session <id>` resume command in your terminal.
- **Inline permissions** — a pending write/edit/shell shows its diff/command in the tool card and asks `Allow? [y/n]`; answer with a keypress.
- **Completed turn activity** — after a turn completes, a `Worked for …` line sits above the final reply. Click it in fullscreen mode with mouse reporting on, or press **Ctrl+O** to toggle the latest turn’s tool calls and output. In inline mode, **Ctrl+O** opens the details below the transcript. **Ctrl+F** can still find text inside folded tool output.
- **Changed files** — `/changes` compares the current workspace with the latest captured turn checkpoint. Press **Enter** for a file’s diff or **e** to open it in `VISUAL` or `EDITOR`. The view covers files within the checkpoint’s capture limits.
- **Queue editing** — `/queue` opens the pending-message list while the agent is working. Press **Enter** to edit, **Shift+↑/↓** to move a message, or **Delete** to remove it before delivery.
- **Approval review** — press **v** at a permission prompt for a scrollable preview. Use **PageUp/PageDown** to scroll, **←/→** for long lines, **[ / ]** for files and **{ / }** for hunks. Press **y** to approve, **n** to deny, or **r** to include a denial reason.
- **Copy and turn navigation** — `/copy` copies the last reply as Markdown, one of its fenced code blocks, or a recent shell command through the system clipboard. `/turns` opens the conversation outline and jumps to the selected prompt in fullscreen or opens a scrollable turn view in inline mode.
- **Saved drafts** — unsent text is saved per session. Use **Ctrl+R** to switch sessions without clearing the draft, or resume the session after reopening BigO. The session picker shows draft previews.
- **Interactive transcript** — press **Ctrl+G** or click an entry in fullscreen. **↑/↓** selects entries, **Enter** toggles tool details, **c** copies the selection, and **Esc** returns to the composer. On a reply, **b** opens its code-block picker. On a user message, **e** recalls its text into the draft without sending; on a tool with a project path, **e** opens the file. The shortcut row follows the selected item.
- **Clickable reviews** — with fullscreen mouse reporting enabled, click a changed-file or turn row to open it, click a diff heading to jump to it, or click **Approve**, **Deny**, or **Deny with reason** in the approval review. The same actions work with the keyboard.
- **Pinned previews** — `/pin` picks a checkpoint diff or live background log, and **p** pins the selected tool’s output or the diff you are reviewing. The pin appears beside the transcript on wide fullscreen terminals and above the composer in a drawer on narrow or inline layouts. **Ctrl+P** toggles it and **Ctrl+PageUp/PageDown** scrolls it while you work.
- **Interrupt** — press **Esc twice** while a run is active (the first press shows a confirmation hint) or Ctrl-C to cancel it (provider request abort + running shell commands are killed via a threaded `AbortSignal`); Ctrl-C again / Ctrl-D exits when idle.

Non-TTY stdin/stdout (pipes, CI) transparently falls back to the readline REPL; one-shot and `--print` modes are unchanged. `--tui` forces the TUI, `--no-tui` forces the REPL.

## Themes

The TUI theme controls accents, borders, code and diff colors, and the subtle `userBg` behind user messages. Built-ins include `midnight` (default), `ember`, `dracula`, `matrix`, and `mono`. In the TUI, `/theme` opens a searchable picker with palette swatches (↑/↓ + Enter). Use `/theme <name>` to switch directly, or set the theme with `--theme <name>` or `BIGO_THEME`. BigO saves the selected theme in `~/.bigo/config.json`.

Custom themes are plain JSON files — **BigO can create its own**: ask it to write `.bigo/themes/ocean.json` (project-local, so its file tools can reach it) or drop one in `~/.bigo/themes/` yourself, then `/theme ocean`. Project themes override global ones with the same name. Partial files are fine — unspecified colors fall back to Midnight, invalid values are ignored:

```json
{
  "name": "ocean",
  "label": "Ocean",
  "colors": { "accent": "#12b5e5", "heading": "#4dd0e1", "success": "#69f0ae", "userBg": "#23303a" }
}
```

## Providers & model picker

Any OpenAI-compatible backend works: **OpenRouter, OpenAI, Command Code, Groq, Together, DeepSeek, Mistral, Ollama, LM Studio**, plus a custom endpoint via `BIGO_BASE_URL` (+ optional `BIGO_API_KEY`). Every chat request carries a `prompt_cache_key` derived from the stable system-prompt + tool-schema prefix (override with `BIGO_PROMPT_CACHE_KEY=<key>`, disable with `BIGO_PROMPT_CACHE_KEY=off`; if a backend rejects the field, BigO retries without it), and OpenRouter additionally gets the ephemeral `cache_control` marker on the system block. When a provider reports cached prompt tokens (OpenAI-style `prompt_tokens_details`, DeepSeek hit/miss, or Anthropic-style read/create fields), the status bar shows the session cache-hit percent next to token total and cost — e.g. `54k tok · cache 38% (19k) · +240 write · $0.0123` on wide terminals, `cache 38%` only on narrow ones; providers that don't report cache usage show nothing there. Each provider reads its key from its own env var (`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `CMD_API_KEY`, `GROQ_API_KEY`, `TOGETHER_API_KEY`, `DEEPSEEK_API_KEY`, `MISTRAL_API_KEY`; locals need none). Command Code's Claude models only serve its Anthropic `/messages` route, so BigO lists only its chat-completions-capable models for that provider.

- **In the TUI:** `/model` or `/providers` opens a searchable picker — ↑/↓ through providers (configured/missing-key marked), Enter, then type to search that provider's live model list (`GET /models`, non-chat models filtered, built-in fallback list offline), Enter to select. Selections persist to `~/.bigo/config.json` and are restored on next launch.
- **API keys** — interactive launches can open without a key. The TUI footer points to `/providers`, where Enter or `K` on an unconfigured provider opens a masked key prompt. In the REPL, use `/setkey [providerId]`. Keys save to `~/.bigo/credentials.json` (`0600`). Environment variables take precedence over stored keys. Non-interactive one-shots still require a key and say so.
- **Precedence:** `--provider`/`--model` flags > `BIGO_PROVIDER`/`BIGO_MODEL` env > saved selection > first keyed provider > OpenRouter default.
- **One-shot/REPL:** `--provider <id> --model <id>`, or `/providers` + `/provider <id>` in the readline REPL.

```bash
bigo --provider groq --model llama-3.3-70b-versatile "fix the tests"
BIGO_PROVIDER=ollama bigo        # local models, no key
```

## Sessions

Sessions live in `~/.bigo/sessions/*.jsonl` (each file records its project directory). 

- **`/new`** starts a fresh session at any time (new session file, empty transcript/context, token + cost totals reset; the previous session is kept and resumable). **`/clear`** only clears the current session's context for the next task, staying in the same session file.
- **File checkpoints + `/rewind` / `/undo`** — before the first mutating tool (`write_file`/`edit_file`/`bash`) of each turn, BigO shadow-copies target files (bash: a bounded whole-tree snapshot) into `~/.bigo/sessions/<session>/checkpoints/`. In the TUI, **`/rewind`** opens a checkpoint picker. Select a row and press **Enter** to preview the files it will restore or delete, the messages it will remove, and the checkpoints it will discard. Press **y** or click **Confirm rewind** to proceed. **`/rewind <n>`** and **`/undo`** open the preview directly. In the readline REPL, `/rewind` lists checkpoints and the numbered command applies them. Rewinds stay within the current `/clear` boundary, and subagent writes use the parent turn's checkpoint. General caps are 200 files and 20 MB per turn, with a 2 MB per-file limit.
- **`/sessions`** (TUI) opens a searchable dropdown of older sessions — time, project, message count and last-message preview; ↑/↓ + Enter replays that session’s transcript and continues it with full history context. In the readline REPL, `/sessions` lists them and `/session <id>` resumes one.
- **`bigo -c`** resumes the most recent session *for the current project* (interactive or one-shot: `bigo -c "keep going"`). `--resume` keeps its original meaning: most recent session overall.
- **Task checklist (`todo` tool)** — for multi-step work the model maintains a session checklist (`add` / `update` / `list`); every call returns the full list, and active items are re-injected into the system prompt each turn (surviving context compaction). State replays from the session transcript on resume and follows `/clear` / `/rewind` truncation automatically. `/todos` prints the current checklist in the REPL and TUI. The tool is main-agent only (subagents cannot see it) and needs no permission.

## Permission modes

| Mode | Writes/edits | Shell (`bash`) | Persisted? |
|---|---|---|---|
| `ask` | prompt (diff preview) | prompt (command preview) | yes |
| `accept-edits` | auto-approved | prompt | yes |
| `auto` / `yolo` (default on startup) | auto-approved | auto-approved | **never** |
| `plan` | denied | denied | yes |

- **TUI** uses **Shift+Tab** to cycle permission modes and **Tab** to complete commands or accept suggestions. `/permissions` opens the mode picker and `/permissions auto` switches directly to Auto. The status bar shows Auto as `⚠ yolo`.
- **REPL:** `/permissions` lists modes, `/permissions <mode>` switches.
- **Prompt answers:** `y` once · `a` always this session (all edits, or that exact bash command) · `n` deny. For bash there’s also **`A` — always allow this exact command**, persisted in `~/.bigo/config.json` (`bashAllowlist`) and honored in later sessions (still denied under `plan`). Manage rules with `/permissions allowlist` and `/permissions allowlist remove <command|index>`.
- **CLI and environment** overrides include `--yolo`, `--permission-mode <mode>`, `--yes` (legacy alias for yolo), and `BIGO_PERMISSION_MODE`. Flags take precedence over the environment, then the saved preference, then the startup default (`yolo`) used by the TUI, REPL and one-shot runs alike.
- Read-only tools (`read_file`, `grep`, `list_files`, `glob`, `web_search`, `web_fetch`) are allowed in every mode, including `plan`.
- The system prompt states the current mode and its implications on every run (e.g. in `plan` the model is told writes/shell will be denied; in `ask`, that a denial means the action did not happen), plus anti-hallucination rules: only report observed facts/outputs, never invent file contents, line numbers, test results or URLs, distinguish attempted/completed/verified, and say “unverified” when tests weren’t run. Shift+Tab and `/permissions` switches apply from the next task.

Planned extensions: per-project `.bigo/permissions.json` policy, a “max mode” cap (e.g. never above `accept-edits` on shared machines), and an audit log of auto-approved actions.

## Subagents

The agent can delegate independent side tasks with the `delegate` tool; each subagent runs in its own isolated context (only the delegation prompt crosses over) and returns a distilled summary:

- **Built-ins:** `explore` (read-only — read/list/glob/grep/web_search/web_fetch, background by default) and `general` (all tools except `delegate`; foreground by default).
- **Background:** returns immediately, runs concurrently (max 3 at once); completion arrives mid-turn as a `<task_notification>` — if the parent is about to finish, the turn automatically waits for the next result and synthesizes it. Results that land between turns are injected into the next one.
- **Safety:** nesting depth is 1 (subagents cannot delegate); background runs are restricted to read-only tools (mutating tools withheld, noted in the ack); per-agent `maxSteps` (explore 12, general 25); permission prompts from foreground subagents surface in the main UI naming the subagent. Ctrl+C cancels the run and its subagents; `/tasks [cancel <id>]` lists/cancels.
- **Step limits:** at its step limit a *foreground* subagent pauses with the same Yes/No picker as the main agent (`Continue?` — Yes grants another `maxSteps`); a *background* subagent instead stops there and its partial result (marked stopped-at-max-steps) is delivered as usual.
- **Progress checks:** the main agent can call `subagent_status [task_id]` mid-flight to see a running child's status, tool-call count, recent activity and latest output — e.g. when you ask "how far has that subagent got?".
- **Message queue:** press Enter while the main agent runs to queue a text message. Pending messages appear above the input and reach the agent in order on its next request after the tool results. If the agent finishes first, the queue starts a follow-up turn. Slash commands and attachments stay in the draft until the agent is idle. Interrupting the run clears the queue.
- **Visibility:** subagent cards show live current-tool activity (`↳ read_file src/auth.ts`) while running and the final result behind Ctrl+O when done; `/tasks <id>` shows a task’s prompt, status and result. Intermediate child tool *outputs* stay inside the child (only its summary crosses back), by design.
- **Custom agents:** markdown files in `~/.bigo/agents/` (global) or `.bigo/agents/` (project, overrides built-ins):

  ```markdown
  ---
  description: Reviews changes for correctness and regressions
  tools: [read_file, grep]
  maxSteps: 15
  background: true
  ---
  Review the current changes. List findings in severity order with file refs.
  ```

  Frontmatter fields: `description`, `tools`, `provider`, `model`, `maxSteps`, `background`; the body is the agent’s system prompt. Disable delegation entirely with `--no-subagents`.

## MCP servers

BigO is an MCP host: external tools, resources, and prompts from [Model Context Protocol](https://modelcontextprotocol.io) servers appear as native tools (`mcp__<server>__<tool>`) alongside built-ins.

Config — `~/.bigo/mcp.json` (global, trusted) and/or `.bigo/mcp.json` / `.mcp.json` in the project (Claude Code–style `mcpServers` key, merged by name with project winning; `${VAR}` expansion in args/env/headers; `"disabled": true` skips a server):

```json
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/files"] },
    "docs": { "url": "https://mcp.example.com/mcp", "headers": { "X-Api-Key": "${DOCS_KEY}" } }
  }
}
```

- **Transports:** stdio subprocess servers and Streamable HTTP (with `Mcp-Session-Id` handling). Servers connect at startup in parallel (bounded handshake, failures warn-only); crash/timeout handling rejects in-flight calls, and a crashed server's tools unregister until reconnect.
- **Tools:** every `tools/list` entry becomes a permission-gated tool (preview shows server/tool/args; `plan` denies, `accept-edits` still prompts, `yolo` allows). Subagents don't see MCP tools unless a custom agent definition lists one explicitly. `notifications/tools/list_changed` refreshes tools live.
- **Resources:** servers with resources also get `mcp__<server>__list_resources` / `read_resource` tools.
- **Prompts:** server prompts become slash commands — `/mcp__<server>__<prompt> arg1 arg2` (positional args in declaration order) — in the TUI menu and REPL.
- **Trust:** project-config servers don't auto-start (a cloned repo shouldn't run commands at you). Approve once per command fingerprint with `/mcp approve <name>`; approvals persist in `~/.bigo/mcp-trust.json`. Global servers are trusted.
- **OAuth (HTTP):** on a 401, BigO follows `resource_metadata` discovery to the token endpoint and obtains tokens via `client_credentials` or a stored `refresh_token` (tokens persist in `~/.bigo/mcp-tokens.json`, 0600, auto-refreshed on expiry/401):
  ```json
  { "url": "https://…/mcp", "oauth": { "clientId": "…", "clientSecret": "${SECRET}", "scope": "mcp:tools" } }
  ```
  Interactive authorization-code/browser flows aren't supported yet — seed `oauth.refreshToken` (or client credentials) in config.
- **Commands:** `/mcp` lists servers/status/tool counts, `/mcp <name>` details one server, `/mcp approve|reconnect <name>` manages trust/lifecycle. Disable everything with `--no-mcp` or `BIGO_MCP=off`. Per-request timeouts default to 30s (`"timeoutMs"` per server).

## Prompting, grounding & token efficiency

Research-backed harness discipline (full report: [reports/Prompt engineering tool calling efficiency.md](<reports/Prompt engineering tool calling efficiency.md>), notes in `research_notes/`):

- **Grounding block** in every system prompt: never speculate about unopened code, an exact escape hatch (“I don't have enough information to confidently assess this”), copy-don't-estimate for paths/lines/APIs/URLs, attempted≠completed≠verified, and tool/file/web content treated as untrusted data (report embedded instructions, never follow them).
- **Tool-calling reliability:** batching instruction for independent calls (executed concurrently, results returned together in call order), instructive schema errors (`path: Expected string…` instead of raw Zod dumps), truncation messages that steer to paging/narrowing, read-before-edit enforced in code, and a doom-loop guard that blocks a third identical call with a change-approach error.
- **Token budget:** leaner dynamic context (README excerpt 1.2k chars, tree ≤80 entries, skills catalog descriptions ≤120 chars, instruction files ≤4k each), trimmed tool descriptions, tool outputs capped at 12k chars, and mechanical history compaction — past ~120k chars of conversation, older tool results are truncated to 1k (recent 6 kept full; session files retain originals, re-read on demand).
- **Prompt caching:** BigO loads the project tree and README through tools when needed. It keeps a stable prompt and appends to model history between compaction checkpoints. Tool results are limited to 8,000 characters in model context, while the transcript retains the original tool output. A context checkpoint is saved when history crosses the budget, so resuming reuses the same shortened history. On OpenRouter the system prompt also carries an ephemeral `cache_control` marker.
- **Usage and cost:** `/usage` shows the session's reported cache reads, uncached input, cache writes, output, and cost. BigO records usage from turns, completed subagents, memory reflection, and suggestions when available. Estimates use cached-input and cache-write prices when the provider publishes them. Provider-reported costs take precedence. A new session starts a new usage total.
- **TUI context meter:** the status bar shows the latest request's input tokens over the model's context limit, with cache reads and writes for that request. The model picker shows context limits and the most recent reading for each model used in the session. `~` marks an estimate and `?` marks unavailable data. Use `/context` for exact reported counts, `/context <tokens>` for a saved display override for the selected model, or `/context auto` to restore provider metadata. Automatic compaction and `/compact` show **Compacting context window…** while the summary runs.

## Self-learning (memory)

BigO learns per project, locally, in plain files you can audit:

- **Episode log** — every completed/errored turn appends a compact record (task preview, tools used, outcome, tokens/cost, provider/model/mode) to `~/.bigo/episodes/<project>.jsonl`. No file contents or secrets (keys are stripped).
- **Reflection lessons** — after a completed turn, reflection extracts up to 3 durable lessons from direct user messages, including queued corrections, and verified tool outcomes. Lessons are saved per project in `~/.bigo/projects/<project>/memory/`. The prompt loads up to 2,000 characters of memory, with user preferences and corrections ahead of project notes. Current instructions take precedence.
- **Your controls** — `/remember <text>` saves a lesson, `/memory` lists the index, and `/memory forget <text>` or `/memory clear` removes lessons. BigO reads the latest saved memory at the start of each turn and keeps it stable during that turn. Use `/memory refresh` to wait for pending reflection. Use `/learning on|off` to control new learning for the session, or disable it with `--no-learning` / `BIGO_LEARNING=0`.
- **Skill distillation (Phase 2):** `/learn skill` (or `bigo --learn-skill`) analyzes recent successful episodes and drafts one reusable workflow into `.bigo/skills/<slug>/SKILL.md` through the normal diff-permission flow — learned skills then compete with hand-written ones in discovery. `/learn refine <name>` revises a project skill against recent episodes (minimal, evidence-backed edits, only for skills inside the working directory). If nothing is worth saving, it creates nothing.
- **Offline prompt optimization (Phase 3, GEPA-lite):** `bigo learn --curate` turns recent successful episodes into eval tasks in `~/.bigo/evals/<project>.jsonl` (add a `"check": "<shell command>"` field to a line to score by exit code; without one, clean completion without tool errors passes). `bigo learn --optimize` runs the baseline and up to 3 model-proposed prompt addenda on the eval set inside throwaway copies of the project, and only offers to apply a variant that beats the baseline (more passes, ties broken by fewer tokens) — confirm interactively or with `--yes`. Winners are saved as versioned files under `~/.bigo/projects/<project>/prompts/` (`v1.md`, `v2.md`, …) with the active version tracked per project; `bigo learn --rollback` steps back. The active addendum loads below AGENTS.md/memory and above nothing else — your custom instructions still outrank it. `bigo learn --stats` prints per-model success/cost stats from episodes, and the model picker marks the best-history model for the current provider with `★ suggested`.

### Instruction-following benchmarks

```bash
bigo learn --bench --provider <provider> --model <model>
bigo learn --bench-json --provider <provider> --model <model> > benchmark.json
```

The suite tests a queued correction, a long file read, conversation compaction, and stale memory. It checks required reads, exact file contents and changed paths, and the model's final answer. Reports include the pass rate, individual failures, elapsed time, tokens, and known costs for the selected model. JSON reports use `null` when total cost is unavailable and include the unpriced request count. A failed case makes the command exit with status 1.

Each case runs the real agent loop against a fresh temporary fixture with local file tools. Project instructions, existing memory, and fallback models are excluded. Pass `--instructions <text>` to compare a prompt change, `--max-steps <n>` to lower the 15-step cap per case, or `--max-cost <usd>` to share a measured-cost cap across the suite. The compaction case sends a synthetic long conversation and needs a model with enough input context for it.

## Skills

Agent Skills (the open `SKILL.md` standard) with progressive disclosure: the prompt catalog lists only each skill’s name + description; full instructions load on demand via the `skill` tool (including bundled `references/`/`scripts/` files by relative path), and users can also invoke `/<skill-name>` directly in the TUI/REPL.

- **Locations (later wins):** `~/.agents/skills`, `~/.claude/skills`, `~/.bigo/skills` (global), then per ancestor from the git root to your cwd: `.agents/skills`, `.claude/skills`, `.bigo/skills`. Claude/OpenCode-written skills work as-is.
- **Format:** a directory named after the skill containing `SKILL.md` with `name` + `description` frontmatter (description ≤1024 chars; skills without one are skipped). Optional fields: `allowed-tools` (advisory list, shown on load), `disable-model-invocation: true` (user-only: hidden from the model/tool), `user-invocable: false` (model-only: hidden from `/` invocation).
- **Commands:** `/skills` opens a searchable dropdown of all discovered skills (Enter runs a user-invocable one); `/<name> [request]` runs one directly with its content preloaded. Bare `/` autocomplete shows only built-in commands (windowed to 8 rows); skill commands appear once you type a prefix like `/cod`. Subagents can use skills only if their tool list includes `skill` (`general` and omitted-tools customs do by default).

```markdown
<!-- .bigo/skills/code-review/SKILL.md -->
---
name: code-review
description: Reviews code for bugs, security issues and style. Use when reviewing changes.
---
Review thoroughly. Check auth flows first; see references/checklist.md.
```

## Instructions (`AGENTS.md` + custom)

The system prompt is assembled from instruction files, broadest first (later layers take precedence):

1. **Global:** `~/.agents/AGENTS.md` (shared), then `~/.bigo/AGENTS.md` (BigO-specific; `$BIGO_HOME/AGENTS.md`)
2. **Local:** every `AGENTS.md` from the git-root ancestor down to the working directory (monorepo-friendly; stops at the git root or `$HOME`)
3. **Custom:** `BIGO_INSTRUCTIONS` env → saved instructions → `--instructions "<text>"` flag

```bash
mkdir -p ~/.bigo && printf 'Always run the full test suite before claiming done.\n' > ~/.bigo/AGENTS.md
bigo --instructions "Prefer small, reviewable edits" "fix the flaky test"
```

In the TUI/REPL, `/instructions` shows your custom instructions, `/instructions <text>` saves them to `~/.bigo/config.json` (applied to later runs), and `/instructions clear` removes them. Files are capped at 8k chars each and deduplicated by real path.

**No `AGENTS.md` yet? Run `/init`** (or `bigo --init`): the agent explores the project — manifests, entry points, test setup — and writes a starter `AGENTS.md` (overview, stack, exact commands, architecture, style, testing, gotchas), creating only that one file. The usual diff permission prompt applies, and `/init` refuses to overwrite an existing `AGENTS.md`.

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
3. **Feed back** tool results and repeat until the model finishes. Steps are **unlimited by default**; pass `--max-steps 25` to cap a task. With a finite cap, an interactive session pauses at the limit so you can review progress — **Yes** grants another batch of `--max-steps` steps, **No** stops the task. Unattended runs (`--print`, background subagents) stop at the cap instead of asking.
4. **Persist** every message/tool event to a JSONL session (`~/.bigo/sessions/<id>.jsonl`), so `--resume` can replay context and you can inspect a session with `tail`/`jq`.

### Safety model

- **Path confinement:** every file tool resolves paths inside the working directory and rejects `..` escapes, absolute paths outside it, *and symlink escapes* (nearest existing ancestor is `realpath`'d).
- **Permissions with diffs:** reads/search are auto-allowed; writes/edits show a unified diff preview (`src/tools/diff.ts`, hand-rolled LCS diff) and shell commands show the exact command, then prompt `[y/N]` unless `--yes` is passed. Denied calls become tool errors the model sees.
- **Validated inputs:** each tool has a Zod schema; arguments are parsed before execution.
- **Blast-radius limits:** tool output truncated (~20k chars), `bash` has a timeout and runs without API-key env vars in its environment.
- **`edit_file` is exact-match:** `oldString` must occur exactly once, so edits can't silently hit the wrong spot.

### Cost & reliability (v2)

- **Cost accounting:** per-step token usage is summed per task, and spend is estimated from reported `usage.cost` or OpenRouter per-token pricing (`GET /models`, cached). `--max-cost <usd>` is enforced across the parent **and its subagents**: every priced response (including delegated foreground/background work and compaction) records into one shared budget, each completed call counted once, and once the total crosses the cap no further model steps start and pending tool calls are answered as skipped instead of executed. A request already in flight when siblings cross the cap still finishes — its cost is only known when the response returns — so concurrent subagents can overshoot the cap by their in-flight spend; work starting after the overrun is recorded stops immediately. Requests with no reported cost and no pricing count as $0 against the cap (they are tracked as unpriced), so the cap only binds once spend is measurable.
- **Retries with backoff:** 429/5xx/network failures retry with exponential backoff; 4xx (except 429) fail fast. Retries never happen once output has streamed to you, so text is never duplicated.
- **Timeouts & fallback:** each request has a deadline (`--timeout <sec>`, abort-based), and `--fallback-model` switches models after the primary exhausts its retries.

## Tools

| Tool | Permission | Notes |
|---|---|---|
| `read_file` | — | line numbers, `offset`/`limit` paging |
| `list_files` | — | depth-limited walk, skips `node_modules/.git/dist` |
| `glob` | — | find files by name pattern (`**/*.test.ts`); `*` within a segment, `**` across dirs; 500-match cap |
| `web_fetch` | — | read a URL's full text via Exa (REST with `EXA_API_KEY`, else keyless MCP, else direct fetch); public http(s) only, local/private refused |
| `grep` | — | `rg` fast path when available, pure-JS fallback; 100-match cap |
| `write_file` | ✓ | creates parent dirs; unified-diff preview at prompt |
| `edit_file` | ✓ | exact-once string replace; unified-diff preview at prompt |
| `multi_edit_file` | ✓ | several exact-once replacements in one file, applied atomically (all validated before any write; overlapping edits rejected); combined diff preview |
| `diagnostics` | — | runs `tsc --noEmit` for TypeScript projects and returns type errors; optional `path` filters to one file. No tsconfig/typescript installed → error directing you to `bash` |
| `bash` | ✓ | `bash -c`, timeout (default 60s), output truncated. `run_in_background: true` starts it detached and returns a task id immediately; completion arrives as `<bash_notification>`. In the TUI, **Ctrl+B** moves a running foreground command to the background the same way (tmux users: Ctrl+B is the tmux prefix — send it through or double-tap). Background tasks list under the status bar and in `/tasks` (with `cancel <id>`) |
| `web_search` | — | Exa web search (titles, URLs, highlights). With `EXA_API_KEY` uses the REST API (free Starter credits); without a key it uses Exa's keyless MCP free tier. `numResults` caps at 10 |
| `web_fetch` | — | read a URL's full text via Exa (REST with `EXA_API_KEY`, else keyless MCP, else direct fetch); public http(s) only, local/private refused |
| `ask_question` | — | Pauses and asks you a clarifying question with up to 4 options (or free text); your answer is returned to the model. Interactive sessions only; subagents cannot ask |
| `scratchpad` | — | Per-session temp workspace at `~/.bigo/sessions/<session>/scratch/` for intermediate files/scripts/notes instead of polluting the project. Actions: `write`/`read`/`list`/`delete`, paths confined to the scratch dir, 1 MiB write cap, no permission prompt (bash in the scratchpad is still permission-gated). Available to the main agent and foreground `general` subagents; withheld from `explore`/background runs. `/scratch` lists it, `/scratch clear` empties it, `/new` starts a fresh one; `/clear` leaves it intact |

## CLI

```
bigo                      interactive REPL
bigo "<task>"             one-shot task
bigo --print "<task>"     stdout = model's text only (tools → stderr)
bigo --acp                Agent Client Protocol over stdio
  --model <id>                  model id for the selected provider
  --provider <id>               openrouter|openai|groq|together|deepseek|mistral|ollama|lmstudio|custom
  --instructions <text>         extra custom instructions for this session
  --init                        generate AGENTS.md for the current project, then exit
  --yes                         auto-allow write/bash tools (same as --yolo)
  --yolo                        bypass all permission prompts (session only)
  --permission-mode <mode>      ask | accept-edits | auto (yolo) | plan
  --max-steps <n>               max model steps per task; 0 or inf = unlimited (default unlimited)
  --max-cost <usd>              stop when estimated spend (incl. subagents) exceeds budget
  --fallback-model <id>         fallback if the primary model fails
  --timeout <sec> / --retries <n>  per-request deadline / retry count
  --session <id> / --resume     session selection (most recent overall)
  -c, --continue                resume the most recent session for this project
  --theme <name>                UI theme (built-in or custom JSON theme)
  --tui / --no-tui              force TUI / force readline REPL (interactive)
  --inline                      TUI inline rendering (terminal scrollback; default: alternate screen)
  --no-subagents                disable the delegate tool
  --thinking <level>            reasoning effort off|low|medium|high (default off; also BIGO_THINKING)
```

REPL commands: `/help`, `/model [id]`, `/thinking [level]`, `/tools`, `/session`, `/rewind [<n>]`, `/undo`, `/clear`, `/exit`.

**Thinking levels:** Use `/thinking <level>` in the TUI or REPL, or **Ctrl+T** in the TUI to cycle `off → low → medium → high`. `off` leaves the provider's default reasoning behavior in effect. The selected level persists in `~/.bigo/config.json`. The status bar shows the selection, any different setting used for the last request, and whether BigO omitted the setting because the backend lacks support or rejected it.
System prompt includes the cwd, a shallow file tree, and `AGENTS.md`/`README.md` when present.

## Project structure

```
src/cli.ts              entrypoint: args, REPL, slash commands
src/config/env.ts       all env reads (typed readEnv/secret keys/home resolution)
src/config/constants.ts shared tunables: defaults, limits, colors
src/config/userConfig.ts persisted provider/model selection (~/.bigo/config.json)
src/providers/registry.ts provider catalog, defaults, factory (OpenAI-compatible)
src/agent/loop.ts       the agent loop
src/agent/provider.ts   OpenRouter SSE client + StreamAssembler
src/agent/types.ts      Message / ToolCall / Provider interface
src/tools/registry.ts   tool specs + OpenAI tool definitions
src/tools/files.ts      read/list/glob/grep/write/edit
src/tools/bash.ts       shell tool (timeout, secret-stripped env)
src/tools/paths.ts      path confinement + walking
src/tools/diff.ts       unified-diff preview generation
src/tui/App.tsx         Ink root: layout, global keys, slash commands
src/tui/state.ts        pure TUI reducer, slash filter, history (unit-tested)
src/tui/useAgent.ts     bridges loop callbacks + keypress permissions to state
src/tui/Transcript.tsx  transcript, tool cards, diff rendering
src/tui/markdown.tsx    hand-rolled markdown → Ink renderer
src/tui/InputBox.tsx    pinned input box, slash menu, history
src/tui/StatusBar.tsx   spinner + model/tokens/cost/mode bar
src/tui/ModelPicker.tsx searchable provider/model picker
src/tui/themes.ts       built-in + custom JSON theme loading
src/tui/theme.tsx       React theme context for components
src/permissions.ts      prompt/auto-allow policy
src/session.ts          JSONL session store
src/prompt.ts           system prompt + AGENTS.md instruction discovery
tests/                  units + mock-provider end-to-end loop test
```

The loop depends only on the small `Provider` interface (`types.ts`), which is what makes the end-to-end test possible with a fake model — no API key, no network, deterministic.

## Testing

```bash
npm test            # vitest: path safety (incl. symlink escape), file tools,
                    # SSE assembly, session store, the full agent loop with a
                    # scripted fake provider, and TUI reducer/component tests
npm run typecheck
npm run ci          # typecheck + tests + build — mirrors CI exactly; run before pushing
```

Requires Node ≥ 22 (`ink` 8 needs it; Node 20 cannot run the TUI).

CI (`.github/workflows/ci.yml`) runs on every PR and push to `main`: typecheck + tests + build on Linux with Node 22 and 24 (**required** — treat red as do-not-merge), plus macOS and Windows on Node 22 as **advisory** signal only (`continue-on-error`) until they are proven green and promoted. Dependabot opens weekly npm + GitHub Actions update PRs through the same checks.

## Releasing

Releases are tag-triggered (`.github/workflows/release.yml`). The source repo stays private; only the published npm tarball is public, under a proprietary license (see `LICENSE`).

1. Run `npm version minor --no-git-tag-version` for a minor release to update `package.json` and the lockfile. Open a PR and merge it once CI is green.
2. Tag the merged commit and push it with `git tag v0.27.0 && git push origin v0.27.0`, substituting the version you are releasing. The workflow checks that the tag matches `package.json`.
3. The workflow re-runs typecheck/tests/build, smoke-tests `node dist/cli.js --help`, publishes the `npm pack` tarball to npm (`--access public`, no provenance — provenance requires a public source repo), then creates a GitHub Release with auto-generated notes and the tarball attached.

Publishing requires an npm token with package publish access in the repo’s `NPM_TOKEN` Actions secret.

**Hardening (optional, needs GitHub Pro):** on Free+private, GitHub cannot enforce branch protection server-side, so merging is gated by convention (PR-only + green Linux checks). After upgrading to Pro, create a ruleset targeting `main`: require a pull request before merging, require the status checks `ci (ubuntu-latest, 22)` and `ci (ubuntu-latest, 24)`, block force pushes. Add the macOS/Windows checks only once their advisory jobs are consistently green.

## Design choices worth talking about in an interview

- **Why no framework?** LangChain/AI SDK would ship faster, but the loop is the product here. ~1 dependency (`zod`) at runtime; everything else is Node built-ins.
- **Why JSONL sessions?** Zero native deps, human-inspectable, trivially append-only. SQLite is the obvious later step if querying matters.
- **Why `rg` with a JS fallback?** Speed on big repos when `rg` exists; deterministic pure-JS walker in CI/minimal environments. `rg` is invoked via `execFile` (no shell), and its exit-1 (no matches) vs exit-2 (bad regex) semantics are handled separately.
- **Why preview-before-permission from a separate `preview()` per tool?** The loop validates args, asks the tool for a human-readable preview of *that exact change*, and only then prompts — so what you approve is what executes, and read-only tools never pay the cost.
- **Failure handling:** every failure mode in tool execution is an observation, not an exception out of the loop. The model is part of the error-recovery path.
- **Why Ink for the TUI?** Its declarative components map to the transcript, tool cards, and input. Ink clips the fullscreen transcript to the visible rows and uses `<Static>` for finished entries in inline mode. The reducer in `state.ts` stays independent of the terminal and can be unit-tested directly.

## Limitations / roadmap

Still intentionally excluded: fullscreen/mouse TUI modes, full CommonMark compliance (the TUI renderer covers the subset models emit in practice), sub-agents, MCP/plugins, a server mode, and full Windows support — on Windows the `bash` tool requires Git Bash on `PATH`, and CI's Windows job is advisory-only until cross-platform shell handling is proven. Natural next candidates: MCP client support for external tools, an `explore` sub-agent, and SQLite sessions if querying matters.

## License

Proprietary — all rights reserved. See `LICENSE`. The published npm tarball is public for installation convenience; the source repository is private and the software is not open source.
