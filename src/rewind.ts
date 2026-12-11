import { CheckpointStore, type CheckpointMeta } from "./checkpoint.js";
import type { SessionStore } from "./session.js";

export interface RewindOutcome {
  meta: CheckpointMeta;
  restoredFiles: string[];
  truncatedTo: number;
}

export function formatCheckpointList(metas: CheckpointMeta[]): string {
  if (!metas.length) return "(no checkpoints yet — checkpoints are created automatically before the first file write/edit/bash in each turn)";
  const lines = metas.map((m) => {
    const files = m.files.length;
    const label = m.isBash
      ? `bash: ${m.bashCommand ?? "(tree snapshot)"}`
      : `${m.tool || "edit"} · ${files} file${files === 1 ? "" : "s"}`;
    return `  #${m.turnSeq}  ${new Date(m.at).toLocaleString()}  ${label}\n      "${m.promptPreview}"`;
  });
  return `Checkpoints (oldest first):\n${lines.join("\n")}\nRewind with /rewind <n> (undoes that turn and everything after it).`;
}

/** Thrown when a rewind targets a checkpoint from before the latest `clear`. */
export class CrossEpochRewindError extends Error {
  constructor() {
    super("Checkpoint predates the last /clear — rewinds cannot cross a clear boundary.");
  }
}

/**
 * Restore checkpoint `meta`: put every captured file back, truncate the
 * session context to before that turn, and prune this + later checkpoints.
 * Returns the outcome, or undefined when the checkpoint no longer exists.
 * Throws CrossEpochRewindError when `meta` predates the latest `clear`.
 */
export function rewindTo(store: CheckpointStore, session: SessionStore, cwd: string, meta: CheckpointMeta): RewindOutcome | undefined {
  const current = store.byId(meta.id);
  if (!current) return undefined;
  if (current.clearEpoch !== session.clearEpoch()) throw new CrossEpochRewindError();
  const restored = store.restore(current, cwd);
  const to = Math.max(0, Math.min(current.startMessageCount, session.loadContextMessages().length));
  session.truncateContext(to);
  store.pruneFrom(current.turnSeq);
  return { meta: current, restoredFiles: restored, truncatedTo: to };
}
