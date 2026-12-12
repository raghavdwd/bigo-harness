"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export interface Bounds {
  maxSteps: number;
  maxCostUsd: number;
  timeoutSec: number;
}

export const DEFAULT_BOUNDS: Bounds = { maxSteps: 25, maxCostUsd: 1, timeoutSec: 120 };

type Phase =
  | "boot"
  | "prompt"
  | "thinking"
  | "toolcall"
  | "result"
  | "diff"
  | "awaiting"
  | "denied"
  | "streaming"
  | "done";

const PROMPT_TEXT = "fix the failing timeout in src/agent/provider.ts, then run the tests";
const COST_PER_STEP = 0.004;

function fmtCost(n: number) {
  return `$${n.toFixed(4)}`;
}

const STEP_LINES: { label: string; detail: string; kind: "read" | "call" | "check" }[] = [
  { label: "read_file", detail: "src/agent/provider.ts", kind: "read" },
  { label: "grep", detail: "timeoutMs — 3 matches", kind: "read" },
  { label: "bash", detail: "npm test", kind: "call" },
  { label: "edit_file", detail: "src/agent/provider.ts", kind: "call" },
  { label: "diagnostics", detail: "tsc --noEmit", kind: "check" },
  { label: "bash", detail: "npm test — 41 passed", kind: "check" },
];

export default function TerminalDemo({
  bounds,
  compact = false,
  autoPlay = true,
}: {
  bounds: Bounds;
  compact?: boolean;
  autoPlay?: boolean;
}) {
  const [phase, setPhase] = useState<Phase>("boot");
  const [typed, setTyped] = useState(0);
  const [stepsUsed, setStepsUsed] = useState(0);
  const [streamed, setStreamed] = useState(0);
  const [denialNote, setDenialNote] = useState("");
  const timers = useRef<number[]>([]);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  const clearTimers = () => {
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
  };
  useEffect(() => () => clearTimers(), []);

  const later = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(fn, ms);
    timers.current.push(id);
  }, []);

  const run = useCallback(() => {
    clearTimers();
    setTyped(0);
    setStepsUsed(0);
    setStreamed(0);
    setDenialNote("");
    setPhase("boot");
    later(() => setPhase("prompt"), 500);
  }, [later]);

  // typing the prompt
  useEffect(() => {
    if (phase !== "prompt") return;
    if (typed >= PROMPT_TEXT.length) {
      later(() => setPhase("thinking"), 650);
      return;
    }
    const id = window.setTimeout(() => setTyped((t) => t + 1), 26);
    timers.current.push(id);
    return () => window.clearTimeout(id);
  }, [phase, typed, later]);

  // thinking → first batch of tool calls
  useEffect(() => {
    if (phase !== "thinking") return;
    later(() => {
      setStepsUsed(2);
      setPhase("toolcall");
    }, 900);
    return clearTimers;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  useEffect(() => {
    if (phase !== "toolcall") return;
    later(() => setPhase("result"), 1100);
    return clearTimers;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  useEffect(() => {
    if (phase !== "result") return;
    later(() => {
      setStepsUsed(3);
      setPhase("diff");
    }, 1000);
    return clearTimers;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  useEffect(() => {
    if (phase !== "diff") return;
    later(() => setPhase("awaiting"), 900);
    return clearTimers;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  // streaming the final answer
  const FULL_ANSWER =
    "Found it — the abort timer was never cleared. Fixed, and all 41 tests pass.";
  useEffect(() => {
    if (phase !== "streaming") return;
    if (streamed >= FULL_ANSWER.length) {
      later(() => {
        setStepsUsed(6);
        setPhase("done");
      }, 500);
      return;
    }
    const id = window.setTimeout(() => setStreamed((s) => s + 2), 22);
    timers.current.push(id);
    return () => window.clearTimeout(id);
  }, [phase, streamed, later]);

  useEffect(() => {
    if (!autoPlay) return;
    run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cost = stepsUsed * COST_PER_STEP;
  const stepPct = Math.min(100, (stepsUsed / Math.max(1, bounds.maxSteps)) * 100);
  const costPct = Math.min(100, (cost / Math.max(0.0001, bounds.maxCostUsd)) * 100);
  const overSteps = stepsUsed >= bounds.maxSteps;
  const overCost = cost >= bounds.maxCostUsd;

  const finishByBounds = (note: string) => {
    setDenialNote(note);
    setPhase("denied");
    later(() => setPhase("done"), 3200);
  };

  const allow = () => {
    if (phaseRef.current !== "awaiting") return;
    if (overCost) {
      finishByBounds(
        `[stopped: cost budget $${bounds.maxCostUsd.toFixed(2)} reached — pending tool calls not executed]`,
      );
      return;
    }
    if (overSteps) {
      finishByBounds(
        `[stopped: step budget ${bounds.maxSteps} reached — pending tool calls not executed]`,
      );
      return;
    }
    setPhase("streaming");
  };

  const deny = () => {
    if (phaseRef.current !== "awaiting") return;
    setDenialNote("Permission denied — edit_file not executed. Try again or pick another approach.");
    setPhase("denied");
    later(() => {
      setStepsUsed(4);
      setPhase("streaming");
    }, 1800);
  };

  const visibleSteps = STEP_LINES.filter((_, i) => {
    if (phase === "boot" || phase === "prompt" || phase === "thinking") return false;
    if (phase === "toolcall" || phase === "result") return i < 2;
    if (phase === "diff" || phase === "awaiting" || phase === "denied") return i < 3;
    if (phase === "streaming") return i < 4;
    return true; // done
  });

  return (
    <div className="instrument" aria-label="Interactive recreation of the bigo terminal">
      <div className="inst-bar">
        <span className="inst-dots" aria-hidden="true"><i /><i /><i /></span>
        <span className="inst-title"><b>bigo</b> — ~/code/bigo-harness</span>
        <span style={{ flex: 1 }} />
        <span className="t-faint">{bounds.maxSteps} steps · {fmtCost(bounds.maxCostUsd)} · {bounds.timeoutSec}s</span>
      </div>

      <div className="inst-body">
        {phase !== "boot" && (
          <>
            <div className="inst-line">
              <span className="t-accent">❯ </span>
              {PROMPT_TEXT.slice(0, typed)}
              {phase === "prompt" && typed < PROMPT_TEXT.length && <span className="caret-blink" />}
            </div>

            {phase === "thinking" && <div className="inst-line t-dim">thinking…</div>}

            {visibleSteps.map((s, i) => (
              <div className="inst-line" key={i}>
                <span className="t-accent">◆ </span>
                <span>{s.label}</span>
                <span className="t-dim">  {s.detail}</span>
                {s.kind === "check" && phase === "done" && i >= 3 && <span className="t-green">  ✓</span>}
              </div>
            ))}

            {(phase === "diff" || phase === "awaiting" || phase === "denied" || phase === "streaming" || phase === "done") && (
              <div className="diff-block" aria-label="Diff permission preview">
                <div className="drow d-head">◆ edit_file src/agent/provider.ts</div>
                <div className="drow d-del">- const timer = setTimeout(() =&gt; controller.abort(), timeoutMs);</div>
                <div className="drow d-add">+ const timer = setTimeout(() =&gt; controller.abort(), timeoutMs);</div>
                <div className="drow d-add">+ timer.unref?.(); // never leak the request timer</div>
              </div>
            )}

            {phase === "awaiting" && (
              <div className="inst-prompt-row">
                <span className="t-dim">Allow this edit?</span>
                <span className="perm-btns">
                  <button type="button" className="perm-btn primary" onClick={allow}>y — allow</button>
                  <button type="button" className="perm-btn" onClick={deny}>n — deny</button>
                </span>
              </div>
            )}

            {phase === "denied" && denialNote && (
              <div className="inst-line t-red">{denialNote}</div>
            )}

            {(phase === "streaming" || phase === "done") && (
              <div className="inst-line" style={{ marginTop: 8 }}>
                {FULL_ANSWER.slice(0, streamed)}
                {phase === "streaming" && streamed < FULL_ANSWER.length && <span className="caret-blink" />}
              </div>
            )}

            {phase === "done" && !denialNote && (
              <div className="inst-line t-green" style={{ marginTop: 6 }}>✓ done in {stepsUsed} steps · {fmtCost(cost)}</div>
            )}
            {phase === "done" && denialNote && (
              <div className="inst-line t-dim" style={{ marginTop: 6 }}>— session paused. nothing ran without your say-so.</div>
            )}
          </>
        )}
      </div>

      <div className="inst-status">
        <span className="meter">
          step {stepsUsed}/{bounds.maxSteps}
          <span className="meter-track"><span className={`meter-fill${stepPct >= 90 ? " hot" : ""}`} style={{ width: `${stepPct}%` }} /></span>
        </span>
        <span className="meter">
          {fmtCost(cost)} / {fmtCost(bounds.maxCostUsd)}
          <span className="meter-track"><span className={`meter-fill${costPct >= 90 ? " hot" : ""}`} style={{ width: `${costPct}%` }} /></span>
        </span>
        <span>timeout {bounds.timeoutSec}s</span>
        <span className="spacer" />
        {!compact && <span className="yolo">⚠ yolo isn’t saved</span>}
        <button type="button" className="replay-btn" onClick={run}>↺ replay</button>
      </div>
    </div>
  );
}
