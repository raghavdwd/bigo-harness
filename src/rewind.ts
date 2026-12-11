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

/**
 * Restore checkpoint `meta`: put every captured file back, truncate the
 * session context to before that turn, and prune this + later checkpoints.
 * Returns the outcome, or undefined when the checkpoint no longer exists.
 */
export function rewindTo(store: CheckpointStore, session: SessionStore, cwd: string, meta: CheckpointMeta): RewindOutcome | undefined {
  const restored = store.restore(meta, cwd);
  const to = Math.max(0, Math.min(meta.startMessageCount, session.loadContextMessages().length));
  session.truncateContext(to);
  store.pruneFrom(meta.turnSeq);
  return { meta, restoredFiles: restored, truncatedTo: to };
}
