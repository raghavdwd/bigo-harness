# Diagnostics + `multi_edit_file` — Design

Status: approved (short-form design). Date: 2026-12-12.

## Intent

Two small, high-frequency capability gaps in the toolset:

1. Changing several hunks in one file takes N sequential `edit_file` calls (each a step, each a chance to drift from a stale read). A single atomic multi-hunk edit is faster and safer.
2. Verifying types after edits means a permission-gated `bash` call running the project's typecheck command. A fixed-invocation diagnostics tool returns just the compiler errors, filterable to one file.

## `multi_edit_file` (new tool, `src/tools/files.ts`)

- Args: `{path, edits: [{oldString, newString}]}` (1–20 edits, `MULTI_EDIT_MAX_EDITS`).
- Separate tool rather than extending `edit_file`; `edit_file` behavior is unchanged.
- **Atomic:** all edits are validated against the *original* text before anything is written — each `oldString` must occur exactly once, must differ from its `newString`, and edit ranges must not overlap. Any failure aborts with an error naming the offending edit (1-based) and leaves the file untouched.
- Applied back-to-front by original offset so earlier replacements don't shift later indices.
- Permission-gated; checkpointed via `checkpointPaths`; diff preview shows all hunks combined (best-effort, like `edit_file`).
- Read-before-edit enforced in the loop (extended from `edit_file` to also cover `multi_edit_file`) and inside the tool when `readFiles` is present.

## `diagnostics` (new tool, `src/tools/diagnostics.ts`)

TypeScript projects only (v1).

- Runs a fixed argv — `tsc --noEmit --pretty false` — with secret env keys stripped and a timeout (`DEFAULT_TIMEOUT_MS`). Binary resolution: `<cwd>/node_modules/.bin/tsc`, else `npx --no-install tsc`; neither found → actionable error.
- No shell and no model-supplied command, so `requiresPermission: false` (same trust class as `grep` shelling out to `rg`); `parallelSafe: true`.
- Optional `path` (confined via `resolveWithin`) filters output lines to that file and appends a count of errors elsewhere.
- Clean project → `No diagnostics found.` Type errors are returned as the tool *result* (not a failure) so the model reads them as observations. Non-error compiler failures (config errors) are also returned verbatim.
- No `tsconfig.json` in the working directory → error directing the model to `bash` with the project's own check command.

### Alternatives considered

- **Auto-run diagnostics after every edit** (loop or `edit_file` result): rejected — full-project `tsc` per edit is slow and noisy when errors pre-date the edit. Can be revisited as opt-in.
- **LSP client** (`typescript-language-server`): rejected for v1 — new dependency plus protocol/server lifecycle; revisit if diagnostics demand grows.
- **Extending `edit_file` with an `edits` array**: rejected — one clear tool per capability matches the existing registry style and keeps `edit_file`'s schema/preview/tests untouched.

## Wiring

- `src/tools/registry.ts`: both tools in `TOOLS`.
- `src/permissions.ts`: `multi_edit_file` joins the `"edits"` session-allow category (so `accept-edits` mode and "always this session" behave like `edit_file`).
- `src/subagents/registry.ts`: `diagnostics` is read-only (available to `explore` too); `multi_edit_file` is mutating (general/background-withheld like `edit_file`).
- `src/prompt.ts`: rules mention `multi_edit_file` for several hunks in one file.
- README tool table + AGENTS.md tool list updated.

## Non-goals

Lint/format diagnostics, fuzzy matching, multi-file atomic edits, edits spanning overlapping ranges, auto-diagnostics on edit.

## Testing

- `multi_edit_file`: multi-hunk success; atomic no-write on a failing edit; overlap rejection; ambiguous `oldString` rejection; identical old/new rejection.
- `diagnostics` (hermetic, fake `tsc` script in a temp `node_modules/.bin`): error passthrough, per-path filtering with elsewhere-count, clean project, missing `tsconfig.json`.
- Loop: read-before-edit blocks `multi_edit_file` until the file is read.
