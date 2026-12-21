import type { CheckpointMeta } from "../checkpoint.js";
import type { RewindPreview } from "../rewind.js";
import { ActionMenu, DiffPage } from "./Panels.js";

export interface RewindPanelState {
  checkpoints: CheckpointMeta[];
  preview?: RewindPreview;
  direct?: boolean;
}

export function RewindPanel({ state, onSelect, onBack, onConfirm, onClose }: {
  state: RewindPanelState;
  onSelect: (meta: CheckpointMeta) => void;
  onBack: () => void;
  onConfirm: (preview: RewindPreview) => void;
  onClose: () => void;
}) {
  if (!state.preview) {
    return (
      <ActionMenu
        title="Rewind session"
        items={state.checkpoints.map((meta) => `#${meta.turnSeq} · ${meta.promptPreview || meta.tool} · ${new Date(meta.at).toLocaleString()}`)}
        empty="No checkpoints in this session since the last /clear."
        hint="↑↓ select · Enter preview · Esc close"
        onClose={onClose}
        onSelect={(index) => onSelect(state.checkpoints[index])}
      />
    );
  }

  const { preview } = state;
  const text = [
    `Keep ${preview.keepMessages} and remove ${preview.removedMessages} conversation message(s).`,
    `Discard ${preview.checkpoints.length} checkpoint(s) from #${preview.meta.turnSeq} onward.`,
    preview.meta.startTranscriptCount === undefined ? "This older checkpoint uses its saved context position." : undefined,
    "",
    ...(preview.files.length ? preview.files.map(({ path, kind }) => `${kind === "restore" ? "+ Restore" : "- Delete"}  ${path}`) : ["No files will change."]),
  ].filter((line) => line !== undefined).join("\n");
  const cancel = state.direct ? onClose : onBack;
  return (
    <DiffPage
      key={preview.meta.id}
      title={`Preview rewind to #${preview.meta.turnSeq}${preview.meta.promptPreview ? ` · ${preview.meta.promptPreview}` : ""}`}
      text={text}
      hint="y Confirm rewind · Esc back"
      onClose={cancel}
      actions={[
        { label: "Confirm rewind", run: () => onConfirm(preview) },
        { label: state.direct ? "Cancel" : "Back", run: cancel },
      ]}
      onAction={(input, key) => {
        if (key.ctrl && input === "c") cancel();
        if (input === "y" && !key.ctrl && !key.meta) onConfirm(preview);
      }}
    />
  );
}
