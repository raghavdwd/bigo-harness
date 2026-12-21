import { CheckpointStore, type CheckpointMeta, type CheckpointRestoreAction } from "./checkpoint.js";
import type { SessionStore } from "./session.js";

export interface RewindOutcome {
  meta: CheckpointMeta;
  restoredFiles: string[];
  truncatedTo: number;
}

export interface RewindPreview {
  meta: CheckpointMeta;
  files: CheckpointRestoreAction[];
  checkpoints: string[];
  keepMessages: number;
  removedMessages: number;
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

export class RewindPreviewChangedError extends Error {
  constructor() {
    super("Files or session history changed since the preview. Review the updated rewind before confirming.");
  }
}

export function previewRewind(store: CheckpointStore, session: SessionStore, cwd: string, meta: CheckpointMeta): RewindPreview | undefined {
  const checkpoints = store.list();
  const current = checkpoints.find((checkpoint) => checkpoint.id === meta.id);
  if (!current) return undefined;
  if (current.clearEpoch !== session.clearEpoch()) throw new CrossEpochRewindError();
  const affected = checkpoints.filter((checkpoint) => checkpoint.turnSeq >= current.turnSeq && checkpoint.clearEpoch === current.clearEpoch);
  const total = session.loadMessages().length;
  const keepMessages = Math.min(total, current.startTranscriptCount ??
    Math.min(current.startMessageCount, session.loadContextMessages().length));
  return {
    meta: current,
    files: store.planRestore(affected, cwd),
    checkpoints: affected.map((checkpoint) => checkpoint.id),
    keepMessages,
    removedMessages: total - keepMessages,
  };
}

/**
 * Restore checkpoint `meta`: put every captured file back, truncate the
 * session context to before that turn, and prune this + later checkpoints.
 * Returns the outcome, or undefined when the checkpoint no longer exists.
 * Throws CrossEpochRewindError when `meta` predates the latest `clear`.
 */
export function rewindTo(
  store: CheckpointStore,
  session: SessionStore,
  cwd: string,
  meta: CheckpointMeta,
  confirmed?: RewindPreview,
): RewindOutcome | undefined {
  const plan = previewRewind(store, session, cwd, meta);
  if (!plan) return undefined;
  if (confirmed && JSON.stringify(confirmed) !== JSON.stringify(plan)) throw new RewindPreviewChangedError();
  const restoredFiles = store.applyRestorePlan(plan.files, cwd);
  session.truncateContext(plan.keepMessages, plan.meta.startTranscriptCount !== undefined);
  store.pruneFrom(plan.meta.turnSeq);
  return { meta: plan.meta, restoredFiles, truncatedTo: plan.keepMessages };
}
