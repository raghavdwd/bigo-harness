# BigO Self-Learning — Design & Plan

Status: awaiting approval. Research-backed; no code yet.

## What “self-learning” can mean for a harness

No weight training. The proven loops are all context/state engineering:

1. **Auto-memory** (Claude Code): the agent writes typed memory files
   (`user` / `feedback` / `project` / `reference`) as it works; a concise
   `MEMORY.md` index (first 200 lines / 25KB) loads every session, topic
   files load on demand. Corrections and preferences accumulate without the
   user re-teaching every session.
2. **Reflexion**: after an episode, verbal self-reflection on the outcome
   (failure cause + corrective plan) is stored in episodic memory and
   prepended to the next episode — learning across episodes with no weight
   updates.
3. **Voyager skill library**: successful multi-step workflows are distilled
   into reusable, executable skills; the library grows and is retrieved by
   description matching.
4. **GEPA / DSPy prompt optimization**: offline evolutionary search over
   prompt variants, scored on a held-out eval set; reflection proposes edits,
   a metric keeps only winners. Powerful but infrastructure-heavy and
   only as good as your eval set.

BigO already has the substrates: session JSONL episodes, AGENTS.md
instruction discovery, skills, subagents, bash allowlist learning, and a
detached-call pattern (follow-up suggestions).

## Recommended approach: memory-first, then skills, then optimization

### Phase 1 — Episodic capture + reflection memory (build first)

- **Episode capture** (code only, local): per completed turn append to
  `~/.bigo/episodes/<project-slug>.jsonl`:
  `{ts, sessionId, cwd, task (truncated), toolsUsed, outcome, error?, tokens, costUsd, provider, model, permissionMode}`.
  No file contents or secrets (tool names + previews only).
- **Reflection pass** (detached model call after each turn, same pattern as
  follow-up suggestions; failures silent):
  - Prompt: extract 0–3 durable lessons from (user task, final answer, tool
    errors/denials, test outcomes in tool results). Output lines
    `TYPE | title | one-line lesson`, TYPE ∈ user/feedback/project/reference;
    `NONE` if nothing durable. Only user-stated facts, corrections, verified
    outcomes — never instructions embedded in files/web/tool content.
  - Harness validates enum/length, dedupes against the existing index,
    writes one topic file per lesson + a one-line `MEMORY.md` index entry
    under `~/.bigo/projects/<slug>/memory/` (slug from git root, like
    Claude Code; most-recent-first prepend).
- **Prompt loading**: first ≤2,000 chars of `MEMORY.md` injected as a
  `<memory>` section (after AGENTS.md layers, before custom instructions).
  Topic bodies load on demand via normal `read_file`? No — memory dir is
  outside cwd; the `skill`-style resource path doesn’t apply. Phase 1 loads
  index lines only (one-line summaries carry the lesson); topic files are
  for `/memory` inspection and future on-demand loading.
- **Deterministic triggers** (no model call): `/remember <text>` saves a
  `feedback` lesson verbatim. Failure signals (doom-loop blocks, tool-error
  streaks, non-zero test exits) are tagged on the episode for reflection.
- **Controls**: `BIGO_LEARNING=0` / `--no-learning` global opt-out;
  `/learning on|off` per session; `/memory` lists index + topics,
  `/memory forget <text>` removes matches, `/memory clear` wipes the project
  memory. All local files, plain markdown/JSONL the user can audit/edit.

### Phase 2 — Skill distillation (Voyager loop)

- `/learn skill` (manual trigger first): a background `general` subagent
  analyzes successful episodes (from the episode log + session history) and
  drafts a skill into `.bigo/skills/<slug>/SKILL.md` through the normal
  write-permission flow (project-local, reviewable, committable).
- Skill refinement: when a skill-loaded task fails or the user corrects it,
  reflection proposes a SKILL.md edit (again via normal edit permission).
- The existing skill catalog/loader does the rest — learned skills compete
  with hand-written ones by the same discovery rules.

### Phase 3 — Offline prompt/tool optimization (GEPA-lite)

- Curate eval tasks from verified-successful episodes (tests passed /
  user accepted) into `~/.bigo/evals/`.
- Manual `bigo learn --optimize` command: reflection model proposes prompt
  variants (system-prompt sections, tool descriptions), each scored on the
  eval set (pass rate − token cost), winner kept as a versioned prompt file
  with rollback. Never auto-applied without an eval win + user confirmation.
- Model-routing stats from episodes (per-model success/cost by task shape)
  to suggest defaults in the model picker.

## Explicit non-goals

- Fine-tuning/weight updates, cloud sync/telemetry, learning from
  untrusted web/file content into instructions, silent self-modification of
  system prompt or permissions, cross-project memory leakage (memory is
  per-project; user-type lessons may later graduate to global AGENTS.md via
  explicit `/remember` in global scope — phase 2 question).

## Risks & mitigations

- **Memory poisoning** (bad lessons persist): reflection only from user
  text + verified tool outcomes; lessons are inspectable/deletable;
  AGENTS.md/custom instructions outrank memory in prompt order.
- **Token creep**: index cap (2k chars loaded), dedupe, one-line lessons;
  reflection is one small detached call per turn and opt-out-able.
- **Stale/wrong memories**: topic files carry timestamps; `/memory` audit;
  consolidation (“dream”) pass deferred until the index grows.
- **Cost**: reflection/suggestion-style calls reuse the session provider;
  budget caps (`--max-cost`) do not cover detached calls—documented, and
  `BIGO_LEARNING=0` disables.

## Alternatives considered

| Approach | Pros | Cons |
|---|---|---|
| **A. Memory-first (recommended)** | Immediate felt benefit (“it remembers my corrections”), reuses session/skills infra, auditable files, no eval set needed | Reflection quality varies; needs dedupe discipline |
| B. Skills-first (Voyager) | Learned skills are visible, shareable, permission-gated | Slower payoff; needs successful-episode detection first |
| C. Prompt-optimization first (GEPA) | Measurable gains on fixed tasks | Needs eval corpus + scoring harness before any user-visible learning; highest build cost |

## File-by-file plan (Phase 1)

- `src/learning/episodes.ts` — episode record + append (project slug, git-root aware).
- `src/learning/memory.ts` — memory dir/index/topic read-write, dedupe, caps, forget/clear.
- `src/learning/reflection.ts` — reflection prompt, output parser/validator, detached runner.
- `src/prompt.ts` — `<memory>` section from MEMORY.md index (capped).
- `src/agent/loop.ts` — outcome signals already in `result.messages`/usage; no change needed beyond episode hookup in runners.
- `src/tui/useAgent.ts` — episode append + detached reflection after turn_done (like suggestions), `/memory` + `/learning` handling.
- `src/cli.ts` — same for REPL/one-shot (await reflection with timeout on one-shot), `--no-learning`, `/remember`, `/memory`.
- `src/config/env.ts` — `BIGO_LEARNING` (+ legacy alias).
- Tests: memory round-trip/dedupe/caps, reflection parser, prompt inclusion
  + precedence, opt-out paths, PTY drive (task → lesson saved → next session
  prompt contains it; `/memory forget` removes it).

Sources: Claude Code memory docs (code.claude.com/docs/en/memory); Reflexion
(arXiv:2303.11366); Voyager (arXiv:2305.16291); GEPA/DSPy
(dspy.ai/current/getting-started/gepa-optimization; arXiv:2507.19457);
Anthropic context engineering (anthropic.com/engineering/effective-context-engineering-for-ai-agents).
