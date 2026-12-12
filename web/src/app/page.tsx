import BoundsLab from "../components/BoundsLab";
import CopyCmd from "../components/CopyCmd";
import TerminalDemo from "../components/TerminalDemo";
import { DEFAULT_BOUNDS } from "../components/TerminalDemo";

const GITHUB = "https://github.com/raghavdwd/bigo-harness";
const NPM = "https://www.npmjs.com/package/bigo-harness";

export default function Home() {
  return (
    <>
      <header className="topbar">
        <a className="brand" href="#top" aria-label="BigO home">
          <span className="mark" aria-hidden="true">◆</span>
          <span className="name">BIGO</span>
        </a>
        <nav aria-label="Primary">
          <a href="#bounds">Bounds</a>
          <a href="#how">How it works</a>
          <a href="#start">Get started</a>
          <a href={GITHUB} target="_blank" rel="noreferrer">GitHub ↗</a>
          <a className="btn-accent nav-cta" href="#start">Install</a>
        </nav>
      </header>

      <main id="top">
        {/* ---------- HERO: counter object ---------- */}
        <section className="hero" aria-label="Introduction">
          <TerminalDemo bounds={DEFAULT_BOUNDS} />
          <h1 className="sentence">A coding agent with a ceiling.</h1>
          <p className="sub">
            BigO streams from any OpenAI-compatible provider, calls real tools in your
            project, and asks before anything destructive. Every run stops at the bounds
            you set.
          </p>
          <div className="spec-row">
            <span className="spec"><b>25</b> steps by default</span>
            <a className="btn-accent" href="#start">npm i -g bigo-harness</a>
            <span className="spec"><b>120s</b> request timeout</span>
          </div>
          <div className="wordmark-wide" aria-hidden="true">BIG<span className="o">O</span></div>
        </section>

        {/* ---------- SHOWCASE / BOUNDS LAB ---------- */}
        <section className="block field-dark" id="bounds">
          <div className="sec-head">
            <h2 className="headline">Named for its bounds.</h2>
            <p className="lede">
              Most agents promise they&rsquo;ll stop eventually. BigO is built around the
              moment it must: max steps, max cost, timeouts — checked on every turn, in
              code, not in the prompt.
            </p>
          </div>
          <div style={{ maxWidth: 1240, margin: "44px auto 0" }}>
            <BoundsLab />
          </div>
        </section>

        {/* ---------- FEATURES: panel with margin notes ---------- */}
        <section className="block" id="features">
          <div className="sec-head">
            <h2 className="headline">The parts that stay yours.</h2>
          </div>
          <div className="feat-panel" style={{ marginTop: 44 }}>
            <div className="feat-row">
              <div>
                <h3>Bounds, enforced in the loop</h3>
                <div className="margin-note">--max-steps 25 · --timeout 120</div>
              </div>
              <div>
                <p>
                  A run ends at a plain-text answer, at your step budget, at your cost
                  budget, or on abort — never because a provider looped forever. When the
                  budget is crossed, pending tool calls are not executed; the partial
                  answer comes back with a <code>[stopped: …]</code> note instead.
                </p>
              </div>
            </div>
            <div className="feat-row">
              <div>
                <h3>Nothing destructive without a preview</h3>
                <div className="margin-note">ask mode · diff preview first</div>
              </div>
              <div>
                <p>
                  Before a write, edit, or shell command, BigO shows you a diff preview
                  and waits. Approve once, approve this session, or deny and it finds
                  another way. <code>yolo</code> exists for trusted stretches — and it is
                  session-only, never persisted to disk.
                </p>
              </div>
            </div>
            <div className="feat-row">
              <div>
                <h3>Any provider, one interface</h3>
                <div className="margin-note">OpenAI-compatible · SSE by hand</div>
              </div>
              <div>
                <p>
                  OpenRouter, OpenAI, Groq, Together, DeepSeek, Mistral, Ollama, LM Studio —
                  or any custom endpoint via <code>BIGO_BASE_URL</code>. The streaming
                  client is hand-written: fragmented text and tool calls are assembled,
                  usage and cached-token fields normalised across providers.
                </p>
              </div>
            </div>
            <div className="feat-row">
              <div>
                <h3>Sessions you can rewind</h3>
                <div className="margin-note">checkpoints · /rewind</div>
              </div>
              <div>
                <p>
                  Sessions are append-only JSONL under <code>~/.bigo</code>. Before the
                  first mutating tool of a turn, BigO shadow-copies the files it&rsquo;s
                  about to touch — so a bad edit is a <code>/rewind</code>, not a git
                  archaeology dig. Resuming replays the transcript; context compactions
                  write checkpoints while the full text stays on disk.
                </p>
              </div>
            </div>
            <div className="feat-row">
              <div>
                <h3>Subagents, with the same bounds</h3>
                <div className="margin-note">delegate · explore</div>
              </div>
              <div>
                <p>
                  The main agent can hand a bounded slice to a subagent — read-only
                  exploration in the background, or a foreground worker that edits.
                  Subagent mutations capture into the parent turn&rsquo;s checkpoint, so
                  one rewind still covers everything.
                </p>
              </div>
            </div>
            <div className="feat-row">
              <div>
                <h3>Hand-written, no framework</h3>
                <div className="margin-note">TypeScript · Node ≥ 22</div>
              </div>
              <div>
                <p>
                  No agent framework, no database, no native deps. The agent loop, SSE
                  client, tool schemas (zod), permissions, sessions, and tests are all
                  written for this repo — which is the point: you can read the whole
                  thing, and the bounds are lines you can point at.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* ---------- HOW IT WORKS: itinerary ---------- */}
        <section className="block field-dark" id="how">
          <div className="sec-head">
            <h2 className="headline">One turn, end to end.</h2>
            <p className="lede">
              The loop in <code className="mono">src/agent/loop.ts</code> — stream, act,
              ask, feed back — until the model answers in plain text or a bound stops it.
            </p>
          </div>
          <div className="itinerary">
            <div className="it-row">
              <span className="what">You give it a task in <code>bigo</code></span>
              <span className="dots" aria-hidden="true" />
              <span className="when">step 0</span>
            </div>
            <div className="it-row">
              <span className="what">It streams from your provider (SSE)</span>
              <span className="dots" aria-hidden="true" />
              <span className="when">≤ 120s / request</span>
            </div>
            <div className="it-row">
              <span className="what">Tool calls are validated, previewed as a diff</span>
              <span className="dots" aria-hidden="true" />
              <span className="when">your call</span>
            </div>
            <div className="it-row">
              <span className="what">Approved tools run in this project — confined to cwd</span>
              <span className="dots" aria-hidden="true" />
              <span className="when">read / write / edit / bash</span>
            </div>
            <div className="it-row">
              <span className="what">Results feed back; failures come back as observations</span>
              <span className="dots" aria-hidden="true" />
              <span className="when">the model recovers</span>
            </div>
            <div className="it-row">
              <span className="what">Repeat — until a plain-text answer, or a bound says stop</span>
              <span className="dots" aria-hidden="true" />
              <span className="when">≤ 25 steps by default</span>
            </div>
            <div className="it-final">
              <span>You hold the answer — and a session you can resume or rewind.</span>
              <span className="dots" aria-hidden="true" />
              <span className="total">25 steps · your budget · 120s</span>
            </div>
          </div>
        </section>

        {/* ---------- GET STARTED: two fields ---------- */}
        <section className="block" id="start" style={{ paddingLeft: 0, paddingRight: 0 }}>
          <div className="two-fields">
            <div className="field field-ink">
              <h3>Install it.</h3>
              <p>
                One global package, Node 22 or newer. Then run <code className="mono">bigo</code> in
                any project — one-shot, REPL, or the full-screen TUI with{" "}
                <code className="mono">--tui</code>.
              </p>
              <div className="field-foot">
                <CopyCmd command="npm i -g bigo-harness" />
              </div>
            </div>
            <div className="field field-accent2">
              <h3>Bring your key.</h3>
              <p>
                BigO talks to any OpenAI-compatible endpoint. Start free on OpenRouter, or
                point <code>BIGO_BASE_URL</code> at Ollama / LM Studio on your own machine.
                You pay your provider; the harness itself is the code.
              </p>
              <div className="field-foot">
                <CopyCmd command="export OPENROUTER_API_KEY=sk-or-..." />
              </div>
            </div>
          </div>
        </section>

        {/* ---------- FAQ: bands ---------- */}
        <section id="faq" aria-label="Frequently asked questions">
          <div className="band band-head" style={{ paddingTop: "clamp(72px, 11vh, 132px)" }}>
            <div className="band-inner">
              <h2 className="band-q">Questions, answered plainly.</h2>
              <p className="band-a">
                The short version: BigO is a small, inspectable agent loop with hard
                budgets — built to be read, not just run.
              </p>
            </div>
          </div>
          {[
            {
              q: "Why put the bounds in the name?",
              a: "Because they're the feature. Unbounded agents fail in expensive, quiet ways — looping on a broken tool, burning tokens on a stuck retry. BigO counts steps, cost, and time in the loop itself and stops cleanly, returning what it has with a note saying why it stopped.",
            },
            {
              q: "Which providers and models work?",
              a: "Any OpenAI-compatible endpoint: OpenRouter, OpenAI, Groq, Together, DeepSeek, Mistral, Ollama, LM Studio, and custom endpoints via BIGO_BASE_URL. Pick a model with BIGO_MODEL; the default is a free OpenRouter model so the first run costs nothing.",
            },
            {
              q: "Is yolo mode saved between sessions?",
              a: "No. yolo is session-only and never persisted — close the terminal and you're back to ask mode. accept-edits approves file edits in-session; plan mode never mutates. The permission mode is a runtime choice, not a file on disk.",
            },
            {
              q: "What happens if it makes a bad edit?",
              a: "Before the first mutating tool of each turn, BigO shadow-copies the files it's about to touch (bash changes get a bounded tree snapshot). /rewind restores that turn's checkpoint. Your git history stays clean and your session carries on.",
            },
            {
              q: "Do I need a database or an account?",
              a: "No. State lives in ~/.bigo (or $BIGO_HOME): config.json, JSONL sessions, and credentials.json at 0600. No database, no native dependencies — npm i -g bigo-harness and you're running.",
            },
          ].map((item) => (
            <div className="band" key={item.q}>
              <div className="band-inner">
                <h3 className="band-q">{item.q}</h3>
                <p className="band-a">{item.a}</p>
              </div>
            </div>
          ))}
        </section>

        {/* ---------- FOOTER ---------- */}
        <footer className="site">
          <div className="foot-word" aria-hidden="true">BIG<span className="o">O</span></div>
          <div style={{ marginTop: 34 }}>
            <CopyCmd command="npm i -g bigo-harness" />
          </div>
          <nav className="foot-links" aria-label="Footer">
            <a href={GITHUB} target="_blank" rel="noreferrer">GitHub ↗</a>
            <a href={NPM} target="_blank" rel="noreferrer">npm ↗</a>
            <a href="#bounds">Bounds</a>
            <a href="#how">How it works</a>
            <a href="#start">Get started</a>
          </nav>
          <p className="foot-fine">◆ BIGO HARNESS — 25 STEPS · YOUR BUDGET · 120S · NO FRAMEWORK</p>
        </footer>
      </main>
    </>
  );
}
