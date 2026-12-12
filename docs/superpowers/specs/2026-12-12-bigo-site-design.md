# BigO site — design

Next.js (App Router) marketing page for BigO Harness in `web/`. The CLI
package is untouched.

## Idea

On this page, a coding agent becomes a bounded instrument: the counter no
longer shows infinite capability, it shows its limits. Borrowed category:
watch / precision-instrument counter — one centred object on a dark field,
very few words, long vertical pauses. The "object" is not a photograph; it
is a live recreation of the real `bigo` TUI.

Source facts (checked in code): bounds defaults `DEFAULT_MAX_STEPS = 25`,
`DEFAULT_TIMEOUT_SEC = 120` (`src/config/constants.ts:10-11`), optional
`--max-cost` (`src/cli.ts:187`), midnight theme coral `#f0925f` on slate
(`src/tui/themes.ts:37-57`), 5-row block wordmark (`src/tui/logo.ts`).

## Tokens

- Ground `#0b0e13`, panel `#131824`, ink `#e8e6e3`, muted `#9a958c`,
  accent coral `#f0925f` (the one accent; also the CTA fill).
- Diff green `#7ee08a` / red `#ff8a7a` only inside the terminal instrument.
- One radius (10px, instrument + buttons), one margin system (32px desktop,
  20px mobile). Square corners elsewhere. No gradients, no shadows as decor.

## Type

- Display: Red Hat Display 900 — wordmark + headlines.
- Text: Red Hat Text 400/500 — body, 17px min, leading 1.5.
- Mono: JetBrains Mono only inside the instrument (the product's voice).
- Loaded via `next/font` with CSS variables; never `<link>` tags.

## Sections (argument order)

1. Hero (counter object): `◆ BIGO` top-left, GitHub top-right; centred
   terminal instrument playing a real loop (prompt → read → diff +
   `Allow? [y/n]` → answer; status bar: step n/25, tokens, cost, `⚠ yolo`);
   wide stretched `BIGO` wordmark; one sentence ("A coding agent with a
   ceiling."); spec row `25 steps` · install button · `120s timeout`
   (plus cost budget where width allows).
2. Showcase: the instrument again at larger scale on a dark row with the
   three bound readouts as instrument dials. Sliders for steps/cost/timeout
   move the same scripted task's stopping point — the live demo.
3. Features ("panel with margin notes"): bounds; diff permission previews;
   any OpenAI-compatible provider; sessions, checkpoints and `/rewind`;
   subagents; hand-written, no framework. Real names, no icon-card grid.
4. How it works ("itinerary on a slip"): stream → call tools → ask
   permission → feed results back → answer, with dot leaders and a final
   inverted result row.
5. Get started (two fields, no fake pricing): install
   `npm i -g bigo-harness` (copy button) vs bring your own key/provider.
6. FAQ: alternating full-bleed bands (why bounds? which providers? is
   `yolo` persisted? can I rewind?).
7. Footer: wordmark as headline, install command, GitHub/npm links.

## Motion & interaction

One orchestrated moment: slow typing/crossfade inside the instrument.
Visitor actions: answer the permission prompt (`y`/`n` or click), replay,
drag bound sliders. No scroll-triggered fade-up everywhere, no marquee.

## Verification

`npm run build` in `web/`, typecheck, then screenshots at desktop / tablet /
phone widths and a critique pass against the anti-slop list (no purple
gradient, no identical cards, no eyebrow labels on every section, body text
in full ink, smallest text ≥13px).
