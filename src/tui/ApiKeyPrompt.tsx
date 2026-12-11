import { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { ProviderDef } from "../providers/registry.js";
import { credentialsFile } from "../config/credentials.js";
import { useTheme } from "./theme.js";

export interface ApiKeyPromptProps {
  def: ProviderDef;
  onSubmit: (key: string) => void;
  onClose: () => void;
  width?: number;
}

export function ApiKeyPrompt({ def, onSubmit, onClose, width = 100 }: ApiKeyPromptProps) {
  const theme = useTheme();
  const col = theme.colors;
  const [value, setValue] = useState("");
  const [visible, setVisible] = useState(false);

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      onClose();
      return;
    }
    if (key.escape) {
      onClose();
      return;
    }
    if (key.tab) {
      setVisible((v) => !v);
      return;
    }
    if (key.return) {
      if (value.trim()) onSubmit(value.trim());
      return;
    }
    if (key.backspace || key.delete) {
      setValue((v) => [...v].slice(0, -1).join(""));
      return;
    }
    if (input && !key.ctrl && !key.meta) {
      setValue((v) => v + input.replace(/\s+/g, ""));
    }
  });

  const panelWidth = Math.max(40, Math.min(width - 2, 92));
  const display = visible ? value : "•".repeat([...value].length);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={col.warning}
      backgroundColor={col.toolBg}
      paddingX={1}
      width={panelWidth}
      marginTop={1}
    >
      <Text bold color={col.warning}>Set {def.label} API key</Text>
      <Text color={col.muted}>
        {def.envKey} is not set. Saved to {credentialsFile()} (0600) and used for this provider;
        the env var still takes precedence.
      </Text>
      <Text color={col.text}>
        <Text color={col.accent}>❯ </Text>
        {value ? display : <Text color={col.muted}>paste key…</Text>}
        <Text color={col.accent}>▌</Text>
      </Text>
      <Text color={col.muted}>Enter save · Tab show/hide · Esc cancel</Text>
    </Box>
  );
}
