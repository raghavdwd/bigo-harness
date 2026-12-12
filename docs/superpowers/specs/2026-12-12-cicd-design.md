# Design: CI/CD for BigO Harness (`bigo`)

- **Date:** 2026-12-12
- **Status:** Design approved in grilling session (Q1–Q27); awaiting spec review before implementation plan
- **Scope:** GitHub Actions CI, Dependabot, tag-triggered GitHub Release + npm publish, package metadata, release runbook

## 1. Context (verified facts)

- Repo `raghavdwd/bigo-harness` is **private**, default branch `main`, on GitHub. PR-based workflow already in use (PRs #1, #2 merged), but unenforced: branch-protection API returns 404, no rulesets exist.
- There is **no `.github/` directory today** — zero automation.
- `package.json`: `bigo-harness@0.25.3`, `private: true`, `bin: bigo -> ./dist/cli.js`, no `engines`, no `files`, no `license`. Scripts: `build` (`tsc`), `test` (`vitest run`), `typecheck` (`tsc --noEmit`), `start` (`tsx src/cli.ts`). No lint/format script exists.
- Baseline is green locally (Node 26): typecheck passes, **263/263 tests pass** (27 files), build succeeds. `dist/cli.js` has a `#!/usr/bin/env node` shebang and is built by `tsc`, not committed (`dist/` is gitignored).
- `node dist/cli.js --help` exits 0 without an API key or TTY (verified via `npm start -- --help`) — a viable smoke test.
- `ink@8.0.0` declares `"engines": {"node": ">=22"}`; `string-width` requires `>=20`. Node 20 cannot run the TUI today.
- Git has **zero tags**; version bumps are manual. There is no `CHANGELOG` and no `LICENSE` file.
- Shell spawning is POSIX-only: `src/tools/background.ts:137` does `spawn("bash", ["-c", ...])` with SIGTERM/SIGKILL cleanup. Tests contain zero platform guards (`process.platform`/`win32`/`darwin` absent).
- npm name `bigo-harness` is unclaimed on the registry (verified 404). `npm pack --dry-run` today ships 187 files including `tests/` and `src/` — a `files` allowlist is required before publishing.
- Current install path (README) is clone + `npm install` + `tsx src/cli.ts`.

## 2. Goals

1. Every PR runs typecheck + tests + build on Linux/Node 22 and 24; red Linux checks are the merge gate (software-enforced once GitHub Pro is adopted; convention-enforced until then — see §7).
2. macOS and Windows run on every PR as advisory signal (Node 22 only) until proven green, then get promoted to required.
3. Cutting a release is one tag push: `vX.Y.Z` (must equal `package.json` version) → verify → test → build → smoke → npm publish (public tarball, token auth, no provenance) → GitHub Release with auto-generated notes and the packed tarball attached.
4. Dependabot keeps npm + Actions dependencies current weekly, through the same CI.
5. Local parity: `npm run ci` mirrors the workflow steps exactly.
6. Cost control: cancel stale PR runs, per-job timeouts, npm cache, trimmed advisory matrix.

## 3. Non-goals

- **Not** open-sourcing the repo. Source stays private; only the published npm tarball is public. Repository flip to public is explicitly rejected in this change.
- **Not** fixing cross-platform shell spawning (`bash` on Windows, signal/tree-kill semantics). Product support for Windows remains "Git Bash required" (documented); real support is separate future work if Windows users appear.
- **Not** building the public website. That is the next feature, in a separate public repo (§9).
- **Not** adding lint/format tooling, semantic-release/changesets, code signing, Homebrew/apt packaging, or an `install.sh`.
- **Not** making the repo public to unlock free branch protection — accepted trade-off is the soft gate until Pro (§7).

## 4. Decisions (settled in grilling, Q1–Q27)

| Topic | Decision |
|---|---|
| Distribution model | Closed source: private GitHub repo; public npm tarball with proprietary license; no provenance (impossible from a private repo) |
| CI gate contents | `typecheck` + `test` + `build` (`tsc` → `dist/`), all three required. Plus `npm run ci` local mirror (+ `verify` alias) |
| Node versions | **22 and 24 only.** Node 20 dropped (ink 8 requires ≥22). Add `"engines": {"node": ">=22"}` to `package.json` |
| OS matrix | Linux 22+24 **required**; macOS + Windows **advisory** (`continue-on-error: true`), Node 22 only. Windows advisory until bash-spawn/signal behavior is proven green |
| Windows product scope | CI-only. Document "Git Bash required on Windows" prerequisite. No shell-spawning code changes |
| Enforcement | PR-only convention + local `npm run ci` now. Documented one-click GitHub **Pro** ruleset for server-side enforcement later (Free + private cannot enforce — protection API 404s today) |
| Release trigger | Push of tag `vX.Y.Z`; tag **must equal** `package.json` `version`, workflow fails fast on mismatch. Bump `package.json` in the same PR that cuts the release |
| Release artifact | `npm pack` tarball via `files: ["dist", "README.md", "LICENSE"]` + `prepack` build; attached to GitHub Release and published to npm (`npm publish --access public`). No provenance flag |
| npm auth | Classic automation `NPM_TOKEN` as repo secret (manual one-time setup by owner). No OIDC trusted publishing (would still yield no provenance from a private repo) |
| Release notes | Auto-generated from merged-PR titles via `gh release create --generate-notes` |
| License / flags | Proprietary `LICENSE` (all rights reserved), `"license": "UNLICENSED"`, `"private": false`, `files` allowlist above |
| Concurrency / cost | `concurrency: cancel-in-progress` on PR branches; 15-minute per-job timeout; `actions/setup-node` cache for `~/.npm` keyed on the lockfile |
| Dependency hygiene | Dependabot weekly: npm ecosystem + GitHub Actions. Its PRs run the same CI |
| Platform | GitHub Actions only; workflows in `.github/workflows/` |
| Website | Separate public repo (`bigo-website`), later feature. Out of scope |

## 5. Workflows

### 5.1 `ci.yml` — pull requests and pushes to `main`

Triggers: `pull_request`, `push` to `main`.

One job, matrix-driven. Job/check names are part of the contract used by the future Pro ruleset (§7) — keep them stable. The job is named `ci` with no custom job `name:`, so the resulting check contexts are exactly `ci (ubuntu-latest, 22)`, `ci (ubuntu-latest, 24)`, `ci (macos-latest, 22)`, `ci (windows-latest, 22)` (matrix values rendered by GitHub). The §7 ruleset requires the two `ubuntu-latest` contexts verbatim.

| OS | Node | Required? | Notes |
|---|---|---|---|
| `ubuntu-latest` | 22, 24 | Yes | Merge gate |
| `macos-latest` | 22 | Advisory (`continue-on-error: true`) | Promote once green |
| `windows-latest` | 22 | Advisory (`continue-on-error: true`) | Promote once bash-spawn proven; CI-only scope (§3) |

Steps per job: checkout → `actions/setup-node` (quoted `"22"`/`"24"`, `cache: npm`, lockfile-keyed) → `npm ci` → `npm run typecheck` → `npm test` → `npm run build`. Workflow-level: `concurrency` group per ref with `cancel-in-progress` for PRs, `timeout-minutes: 15` per job, minimal `permissions: contents: read`.

On Windows the advisory job is expected to be informative, not gating: the suite has zero platform guards today and spawns `bash` (product prerequisite: Git Bash on PATH for end users; the runner image ships Git Bash but the job must not be treated as proof of product support).

### 5.2 `release.yml` — tag-triggered release + npm publish

Trigger: push of tag `v*.*.*`.

Permissions: `contents: write` (GitHub Release creation). No `id-token` (no provenance/OIDC publishing in this design).

Steps:

1. Checkout with `fetch-depth: 0` (needed for `--generate-notes` previous-tag detection).
2. Setup Node 22 with npm cache; `npm ci`.
3. **Fail fast** if `v$(node -p "require('./package.json').version")` ≠ pushed tag.
4. `npm run typecheck && npm test && npm run build`.
5. Smoke: `node dist/cli.js --help` must exit 0 (verified headless/keyless-safe today).
6. `npm pack` → produces `bigo-harness-<version>.tgz` (runs `prepack` build; `files` allowlist limits contents to `dist/`, `README.md`, `LICENSE`, `package.json`).
7. Publish to npm: `npm publish ./bigo-harness-<version>.tgz --access public` with `NODE_AUTH_TOKEN` from the `NPM_TOKEN` secret. **No `--provenance`.** Guard: if the `NPM_TOKEN` secret is absent the publish step fails with a clear auth error (it does not silently skip) — the GitHub Release half (§5.2 step 8) is unaffected and proceeds; create it manually afterwards if needed. (Known trade-off: secret-presence checks on `pull_request` events leak nothing, but tag-push-only workflows make an unconditional step safe.)
8. Create/update GitHub Release: `gh release create "$tag" --title "bigo $tag" --generate-notes ./bigo-harness-<version>.tgz`.

Ordering note: if step 7 succeeds and step 8 fails (or vice versa), re-running is not fully idempotent (npm rejects duplicate versions; `gh release create` rejects existing releases). Recovery is manual (create the missing half by hand); acceptable at this release cadence, recorded here so it is a known property, not a surprise.

### 5.3 `dependabot.yml`

Weekly (Monday) updates for: `npm` (`directory: "/"`) and `github-actions` (`directory: "/"`). Default grouping (one PR per dependency). Dependabot PRs run `ci.yml` like any PR; merging them follows the same Linux gate.

## 6. Package metadata changes (`package.json`, `LICENSE`)

- Add proprietary `LICENSE` file (all rights reserved); set `"license": "UNLICENSED"`.
- Flip `"private": true` → `false` (publishing is blocked while `private: true`; flip lands in the same change that adds the publish workflow — until the first release, guard against accidental local `npm publish` by simply not running it).
- Add `"engines": {"node": ">=22"}` (documents the ink-8 floor; Node 20 users fail loudly at install instead of breaking in the TUI).
- Add `"files": ["dist", "README.md", "LICENSE"]`.
- Add scripts:
  - `"prepack": "npm run build"` — guarantees `dist/` is fresh in any packed/published tarball.
  - `"ci": "npm run typecheck && npm test && npm run build"` — local mirror of `ci.yml` steps, same order.
  - `"verify": "npm run ci"` — alias.
- Add `"repository"` field pointing at `git+https://github.com/raghavdwd/bigo-harness.git` (improves npm page metadata; no provenance is generated from it while the repo is private).

README updates in the same change: a Development section (`npm run ci` before pushing; CI matrix + advisory policy), a "Releasing" section (tag flow, version-bump PR, manual prerequisites §8, Pro ruleset runbook §7), and a Windows note (Git Bash prerequisite for the `bash` tool). Keep claims accurate: until the first publish, install instructions must not claim `npm i -g bigo-harness` works — that line goes in only after the first successful release (or is phrased as "from v0.26.0").

Note: `npm pack` always includes `package.json`, `README.md`, and `LICENSE` regardless of `files`; the allowlist's job is to *exclude* `src/`, `tests/`, and everything else (today: 187 files → a handful).

## 7. Enforcement: soft gate now, Pro ruleset later

GitHub Free + private repo cannot use branch protection or rulesets (protection API currently 404s; rulesets are public-repo-only on Free). Until the owner upgrades to Pro, enforcement is convention:

- Work lands on `main` only via PR (existing habit — PRs #1, #2 already followed this).
- Run `npm run ci` locally before pushing; treat red Linux checks as must-not-merge.
- Do not push directly to `main` except for the release-prep version bump PR flow itself (still a PR).

**One-time Pro setup (documented runbook, applied by owner when ready):** upgrade to GitHub Pro, then create a ruleset targeting `main`:

- Require a pull request before merging; no direct pushes.
- Require status checks — exactly the Linux job names from `ci.yml` (Node 22 and Node 24). Advisory macOS/Windows checks are *not* listed until promoted (§5.1).
- Block force pushes.
- (Owner-admin bypass remains available in GitHub's UI; that is accepted for a solo-owner repo.)

The implementation change includes this runbook in `README.md` (Development/Releasing sections) so the upgrade is a checklist, not archaeology. No workflow code depends on Pro being active.

## 8. Manual prerequisites (owner actions — cannot be automated)

| # | Action | Blocks |
|---|---|---|
| 1 | Create npm automation token (npmjs.com → Access Tokens) for the account that will own `bigo-harness`; add it as repo secret `NPM_TOKEN` (Settings → Secrets and variables → Actions) | npm publish step of `release.yml` (GitHub Release creation still works without it) |
| 2 | (Later, optional) Upgrade GitHub to Pro and apply the §7 ruleset | Server-side merge blocking |
| 3 | For each release: bump `version` in `package.json` via PR, merge, then `git tag vX.Y.Z && git push origin vX.Y.Z` | The release itself |

Verified already: the npm name `bigo-harness` is free; token creation needs no other account setup.

## 9. Explicitly deferred (recorded, not forgotten)

- **Public website on Vercel Hobby** — next feature, separate public repo (`bigo-website`). Vercel Hobby deploys private *personal-account* repos solo (commit author must be team owner) but cannot deploy private repos owned by an org/workspace/group; a separate public repo sidesteps all of it. No website code or Vercel config in this change.
- **Windows product support** — cross-platform shell spawning (`cmd`/PowerShell fallback, tree-kill vs SIGTERM/SIGKILL), `USERPROFILE`/`HOME` handling, test platform guards. Triggered by real Windows users or CI advisory results proving the gap is small.
- **Repo going public** — would unlock free rulesets, free public-repo Actions minutes, and npm provenance. Revisit only if the closed-source stance changes.
- **GitHub Pro ruleset** — §7 runbook; apply when the $4/mo is worth hard enforcement.
- **Advisory → required promotion** for macOS/Windows — promote each OS's checks into the §7 ruleset only after consecutive green PR runs.

## 10. Cost envelope (private-repo metered minutes)

From GitHub billing docs: Free includes $12/mo of compute; Linux $0.006/min, Windows $0.010/min, macOS $0.062/min (standard runners). This design's worst case per PR run: 2× Linux (~$0.012–0.018) + 1× macOS (~$0.12–0.19) + 1× Windows (~$0.02–0.03) ≈ **≤ $0.25/PR** at observed job durations (suites currently run in seconds locally; cold `npm ci` dominates). `cancel-in-progress` + 15m timeouts + npm cache keep stale/looping runs from compounding. If the bill ever becomes visible, the first lever is dropping the macOS advisory job (10× Linux cost), not shrinking Linux coverage. Dependabot adds a weekly PR cadence (~1–3 PRs/week, each running the full matrix) — included in the envelope above per-PR, not free.

## 11. Verification plan (implementation phase)

1. `npm run ci` — typecheck + 263 tests + build all green locally.
2. `npm pack --dry-run` — tarball contains only `dist/`, `README.md`, `LICENSE`, `package.json` (no `src/`, no `tests/`); `dist/cli.js` present and executable.
3. Smoke from the packed tarball: extract to a temp dir, `npm install` the tarball, `bigo --help` exits 0. (Proves end-user install path without a registry publish.)
4. Workflow YAML validity: parse both workflows + `dependabot.yml` (e.g. `actionlint` if available, else a YAML parser) and confirm check/job names match §7's expected required contexts.
5. First real release is the end-to-end test: version-bump PR → tag `v0.26.0` → watch `release.yml` produce the npm package + GitHub Release; verify `npx bigo-harness --help` (or `npm i -g bigo-harness`) works from a clean directory.
6. Confirm advisory jobs appear (and are non-blocking) on the first PR; confirm a deliberately broken Linux test blocks the *convention* gate (red check visible, PR not merged).

## 12. Risks / open properties

- **Soft gate is honor-system** until Pro: nothing technically prevents a direct red push to `main`. Accepted explicitly (Q23); mitigated by PR-only habit + `npm run ci`.
- **Advisory Windows may stay red indefinitely.** That is the designed behavior (signal without blocking), but someone must periodically decide: fix product support, or drop the job. No auto-expiry in this design.
- **Token longevity:** classic automation tokens do not expire, but are full-account credentials — treat `NPM_TOKEN` as sensitive; rotate if leaked. (Recorded trade-off vs. OIDC, which is tokenless but yields no provenance from a private repo.)
- **Non-idempotent release (§5.2 ordering note)** and duplicate-version failures require manual recovery; acceptable at manual-tag cadence.
- **`prepack` builds with devDependencies present** — the release job installs all deps (`npm ci`), so `tsc` is available. A consumer installing from the tarball never runs `prepack`.
- **`files` + gitignored `dist/`:** npm's `files` field overrides `.gitignore` for packing, so tarballs include freshly built `dist/` even though git does not track it. Verified behavior; `npm pack --dry-run` check in §11.2 is the guard.
