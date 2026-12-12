"use client";

import { useState } from "react";

export default function CopyCmd({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="copy-cmd">
      <span className="dollar" aria-hidden="true">$</span>
      <code>{command}</code>
      <button
        type="button"
        className={`copy-btn${copied ? " copied" : ""}`}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(command);
          } catch {
            /* clipboard unavailable — still show feedback */
          }
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1800);
        }}
        aria-live="polite"
      >
        {copied ? "copied ✓" : "copy"}
      </button>
    </span>
  );
}
