"use client";

import { useMemo, useState } from "react";
import TerminalDemo, { DEFAULT_BOUNDS, type Bounds } from "./TerminalDemo";

export default function BoundsLab() {
  const [bounds, setBounds] = useState<Bounds>(DEFAULT_BOUNDS);
  const [runId, setRunId] = useState(0);

  const dials = useMemo(
    () => [
      {
        id: "steps" as const,
        name: "Max steps",
        flag: "--max-steps",
        value: bounds.maxSteps,
        display: `${bounds.maxSteps}`,
        unit: "steps",
        min: 3,
        max: 60,
        step: 1,
        note: "Default 25. One step is one model turn — stream, tools, feed back.",
        set: (v: number) => setBounds((b) => ({ ...b, maxSteps: v })),
      },
      {
        id: "cost" as const,
        name: "Max cost",
        flag: "--max-cost",
        value: bounds.maxCostUsd,
        display: `$${bounds.maxCostUsd.toFixed(2)}`,
        unit: "",
        min: 0.02,
        max: 5,
        step: 0.01,
        note: "Optional budget in USD. When spend crosses it, pending tool calls are not executed.",
        set: (v: number) => setBounds((b) => ({ ...b, maxCostUsd: v })),
      },
      {
        id: "timeout" as const,
        name: "Request timeout",
        flag: "--timeout",
        value: bounds.timeoutSec,
        display: `${bounds.timeoutSec}`,
        unit: "sec",
        min: 10,
        max: 600,
        step: 5,
        note: "Default 120s per request, with retries. A slow provider can’t hang your terminal forever.",
        set: (v: number) => setBounds((b) => ({ ...b, timeoutSec: v })),
      },
    ],
    [bounds],
  );

  const restart = () => setRunId((n) => n + 1);

  return (
    <>
      <TerminalDemo key={runId} bounds={bounds} compact />
      <div className="dials" onChange={restart}>
        {dials.map((d) => (
          <div className="dial" key={d.id}>
            <div className="dial-name">{d.name}</div>
            <div className="dial-val">
              {d.display}
              {d.unit ? <small> {d.unit}</small> : null}
            </div>
            <input
              type="range"
              aria-label={`${d.name} (${d.flag})`}
              min={d.min}
              max={d.max}
              step={d.step}
              value={d.value}
              onChange={(e) => d.set(Number(e.target.value))}
            />
            <div className="dial-note">{d.note}</div>
            <div className="dial-flag">{d.flag}</div>
          </div>
        ))}
      </div>
      <p style={{ maxWidth: 1240, margin: "22px auto 0", color: "var(--muted)", fontSize: "var(--step-small)" }}>
        Drag a bound down, then hit <span className="mono">↺ replay</span> in the instrument
        and allow the edit — the run stops at your ceiling instead of finishing.
      </p>
    </>
  );
}
