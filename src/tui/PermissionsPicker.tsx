import { useState } from "react";
import { Box, Text, useInput } from "ink";
import { PERMISSION_MODES, type PermissionMode } from "../permissions.js";
import { useTheme } from "./theme.js";

export interface PermissionsPickerProps {
  currentMode: PermissionMode;
  onSelect: (mode: PermissionMode) => void;
  onClose: () => void;
  width?: number;
}

export function PermissionsPicker({ currentMode, onSelect, onClose, width = 100 }: PermissionsPickerProps) {
  const theme = useTheme();
  const col = theme.colors;
  const [index, setIndex] = useState(() => {
    const i = PERMISSION_MODES.findIndex((m) => m.id === currentMode);
    return i === -1 ? 0 : i;
  });
  const sel = Math.min(index, PERMISSION_MODES.length - 1);

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      onClose();
      return;
    }
    if (key.escape) {
      onClose();
      return;
    }
    if (key.upArrow || key.downArrow) {
      const delta = key.upArrow ? -1 : 1;
      setIndex((sel + delta + PERMISSION_MODES.length) % PERMISSION_MODES.length);
      return;
    }
    if (key.return) {
      onSelect(PERMISSION_MODES[sel].id);
    }
  });

  const panelWidth = Math.max(40, Math.min(width - 2, 92));

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={col.accent}
      backgroundColor={col.toolBg}
      paddingX={1}
      width={panelWidth}
      marginTop={1}
    >
      <Box justifyContent="space-between">
        <Text bold color={col.accent}>Permission mode</Text>
        <Text color={col.muted}>Esc close · ↑↓ · Enter</Text>
      </Box>
      <Box flexDirection="column">
        {PERMISSION_MODES.map((m, i) => {
          const isSel = i === sel;
          const isYolo = m.id === "yolo";
          return (
            <Box key={m.id} backgroundColor={isSel ? col.selectionBg : undefined} paddingX={1}>
              <Text color={col.text}>
                <Text color={col.accent}>{isSel ? "❯ " : "  "}</Text>
                <Text bold={isSel} color={isYolo ? col.warning : undefined}>{m.label}</Text>{" "}
                {m.id === currentMode && <Text color={col.success}>✓ </Text>}
                <Text color={col.muted}>{m.description}</Text>
              </Text>
            </Box>
          );
        })}
      </Box>
      <Text color={col.muted}>↑↓ navigate · Enter switch mode</Text>
    </Box>
  );
}
