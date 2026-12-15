import { useEffect, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { ModelInfo, RequestMetrics } from "../agent/types.js";
import { useTheme } from "./theme.js";
import type { ProviderDef, ProviderStatus } from "../providers/registry.js";

export function filterProviders(statuses: ProviderStatus[], query: string): ProviderStatus[] {
  const q = query.trim().toLowerCase();
  if (!q) return statuses;
  return statuses.filter(
    (s) => s.def.label.toLowerCase().includes(q) || s.def.id.toLowerCase().includes(q),
  );
}

export function filterModels(models: ModelInfo[], query: string): ModelInfo[] {
  const q = query.trim().toLowerCase();
  if (!q) return models;
  return models.filter(
    (m) => m.id.toLowerCase().includes(q) || (m.name ?? "").toLowerCase().includes(q),
  );
}

export { windowRange } from "./state.js";
import { formatContextFill, formatTokens, windowRange } from "./state.js";

export function formatContext(ctx?: number): string {
  if (!ctx) return "";
  if (ctx >= 1_000_000) return `${Number((ctx / 1_000_000).toFixed(1))}M ctx`;
  if (ctx >= 1_000) return `${Math.round(ctx / 1_000)}k ctx`;
  return `${ctx} ctx`;
}

export function formatPricing(m: ModelInfo): string {
  if (!m.pricing) return "";
  const { promptPerToken: p, completionPerToken: c } = m.pricing;
  if (p === 0 && c === 0) return "free";
  return `$${(p * 1_000_000).toFixed(2)}/$${(c * 1_000_000).toFixed(2)} per 1M`;
}

const PAGE_SIZE = 10;

interface ModelsState {
  providerId: string;
  status: "loading" | "ready" | "error";
  list: ModelInfo[];
  error?: string;
}

export interface ModelPickerProps {
  statuses: ProviderStatus[];
  currentProviderId: string;
  currentModel: string;
  loadModels: (providerId: string) => Promise<ModelInfo[]>;
  getRequestMetrics?: (providerId: string, model: string) => RequestMetrics | undefined;
  getContextWindowOverride?: (providerId: string, model: string) => number | undefined;
  onSelect: (providerId: string, model: string) => void;
  /** Called when the user tries to use a provider that has no API key yet. */
  onRequestApiKey?: (def: ProviderDef) => void;
  /** Episode-history suggestion for the provider in `suggestedForProvider`. */
  suggestedModel?: string;
  suggestedForProvider?: string;
  onClose: () => void;
  spinner?: string;
  width?: number;
}

export function ModelPicker({
  statuses,
  currentProviderId,
  currentModel,
  loadModels,
  getRequestMetrics,
  getContextWindowOverride,
  onSelect,
  onRequestApiKey,
  suggestedModel,
  suggestedForProvider,
  onClose,
  spinner = "⠋",
  width = 100,
}: ModelPickerProps) {
  const [mode, setMode] = useState<"providers" | "models">("providers");
  const [providerQuery, setProviderQuery] = useState("");
  const [modelQuery, setModelQuery] = useState("");
  const [providerIndex, setProviderIndex] = useState(() => {
    const i = statuses.findIndex((s) => s.def.id === currentProviderId);
    return i === -1 ? 0 : i;
  });
  const [modelIndex, setModelIndex] = useState(0);
  const [modelsState, setModelsState] = useState<ModelsState | null>(null);
  const cacheRef = useRef(new Map<string, ModelInfo[]>());
  const requestRef = useRef<string | null>(null);

  const filteredProviders = filterProviders(statuses, providerQuery);
  const pIdx = Math.min(providerIndex, Math.max(0, filteredProviders.length - 1));
  const selectedStatus = filteredProviders[pIdx];

  const filteredModels = modelsState ? filterModels(modelsState.list, modelQuery) : [];
  const mIdx = Math.min(modelIndex, Math.max(0, filteredModels.length - 1));

  useEffect(() => {
    if (mode !== "models" || !selectedStatus) return;
    const providerId = selectedStatus.def.id;
    const cached = cacheRef.current.get(providerId);
    if (cached) {
      setModelsState({ providerId, status: "ready", list: cached });
      return;
    }
    requestRef.current = providerId;
    setModelsState({ providerId, status: "loading", list: [] });
    loadModels(providerId)
      .then((list) => {
        cacheRef.current.set(providerId, list);
        if (requestRef.current === providerId) {
          setModelsState({ providerId, status: "ready", list });
          if (providerId === currentProviderId) {
            const cur = list.findIndex((m) => m.id === currentModel);
            if (cur > 0) setModelIndex(cur);
          }
        }
      })
      .catch((err: Error) => {
        if (requestRef.current !== providerId) return;
        const def = statuses.find((s) => s.def.id === providerId)?.def;
        const fallback = (def?.staticModels ?? []).map((id) => ({ id }));
        setModelsState({ providerId, status: "error", list: fallback, error: err.message });
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, selectedStatus?.def.id]);

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      onClose();
      return;
    }

    if (key.escape) {
      if (mode === "models") {
        setMode("providers");
        setModelQuery("");
        if (selectedStatus) {
          const i = statuses.findIndex((s) => s.def.id === selectedStatus.def.id);
          if (i >= 0) setProviderIndex(i);
        }
      } else {
        onClose();
      }
      return;
    }

    if (key.upArrow || key.downArrow) {
      const delta = key.upArrow ? -1 : 1;
      if (mode === "providers" && filteredProviders.length) {
        setProviderIndex((pIdx + delta + filteredProviders.length) % filteredProviders.length);
      } else if (mode === "models" && filteredModels.length) {
        setModelIndex((mIdx + delta + filteredModels.length) % filteredModels.length);
      }
      return;
    }

    if (key.return) {
      if (mode === "providers") {
        if (selectedStatus) {
          if (!selectedStatus.configured && selectedStatus.def.requiresKey && onRequestApiKey) {
            onRequestApiKey(selectedStatus.def);
          } else {
            setMode("models");
            setModelQuery("");
            setModelIndex(0);
          }
        }
      } else {
        const model = filteredModels[mIdx];
        if (model && selectedStatus) onSelect(selectedStatus.def.id, model.id);
      }
      return;
    }

    if (key.backspace || key.delete) {
      if (mode === "providers") {
        setProviderQuery((q) => q.slice(0, -1));
        setProviderIndex(0);
      } else if (modelQuery) {
        setModelQuery((q) => q.slice(0, -1));
        setModelIndex(0);
      } else {
        setMode("providers");
      }
      return;
    }

    if (input && !key.ctrl && !key.meta) {
      const clean = input.replace(/[\r\n]+/g, " ");
      if (
        mode === "providers" &&
        !providerQuery &&
        clean === "k" &&
        selectedStatus &&
        !selectedStatus.configured &&
        selectedStatus.def.requiresKey &&
        onRequestApiKey
      ) {
        onRequestApiKey(selectedStatus.def);
        return;
      }
      if (mode === "providers") {
        setProviderQuery((q) => q + clean);
        setProviderIndex(0);
      } else {
        setModelQuery((q) => q + clean);
        setModelIndex(0);
      }
    }
  });

  const theme = useTheme();
  const col = theme.colors;
  const panelWidth = Math.max(40, Math.min(width - 2, 92));
  const query = mode === "providers" ? providerQuery : modelQuery;
  const [mStart, mEnd] = windowRange(filteredModels.length, mIdx, PAGE_SIZE);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={col.accent} paddingX={1} width={panelWidth} marginTop={1}>
      <Box justifyContent="space-between">
        <Text bold color={col.accent}>
          {mode === "providers" ? "Select provider" : `Model — ${selectedStatus?.def.label ?? ""}`}
        </Text>
        <Text color={col.muted}>Esc {mode === "models" ? "back" : "close"} · ↑↓ · Enter</Text>
      </Box>
      <Text color={col.text}>
        <Text color={col.accent}>Search: </Text>
        {query}
        <Text color={col.accent}>▌</Text>
      </Text>

      {mode === "providers" ? (
        <Box flexDirection="column">
          {filteredProviders.length === 0 && <Text color={col.muted}>No providers match “{query}”</Text>}
          {filteredProviders.map((s, i) => (
            <Box key={s.def.id} backgroundColor={i === pIdx ? col.selectionBg : undefined} paddingX={1}>
              <Text color={col.text}>
                <Text color={col.accent}>{i === pIdx ? "❯ " : "  "}</Text>
                <Text bold={i === pIdx}>{s.def.label}</Text>{" "}
                {s.def.id === currentProviderId && <Text color={col.success}>✓ </Text>}
                <Text color={s.configured ? col.muted : col.warning}>
                  {s.configured ? (s.def.envKey ?? "local") : `set ${s.def.envKey ?? "API key"}`}
                </Text>
              </Text>
            </Box>
          ))}
        </Box>
      ) : (
        <Box flexDirection="column">
          {modelsState?.status === "loading" && (
            <Text>
              <Text color={col.accent}>{spinner}</Text> <Text color={col.text}>Loading models…</Text>
            </Text>
          )}
          {modelsState?.status === "error" && (
            <Text color={col.warning}>
              Could not load models ({modelsState.error})
              {modelsState.list.length ? " — showing built-in list" : ""}
            </Text>
          )}
          {modelsState?.status !== "loading" && filteredModels.length === 0 && (
            <Text color={col.muted}>No models match “{query}”</Text>
          )}
          {filteredModels.slice(mStart, mEnd).map((m, j) => {
            const i = mStart + j;
            const latest = modelsState ? getRequestMetrics?.(modelsState.providerId, m.id) : undefined;
            const request = latest?.model === m.id ? latest : undefined;
            const override = modelsState ? getContextWindowOverride?.(modelsState.providerId, m.id) : undefined;
            const meta = [
              `ctx ${formatContextFill(request, override ?? m.contextLength)}`,
              request?.cachedTokens === undefined ? "" : `cache ${formatTokens(request.cachedTokens)}`,
              formatPricing(m),
            ].filter(Boolean).join(" · ");
            return (
              <Box key={m.id} backgroundColor={i === mIdx ? col.selectionBg : undefined} paddingX={1}>
                <Text color={col.text}>
                  <Text color={col.accent}>{i === mIdx ? "❯ " : "  "}</Text>
                  <Text bold={i === mIdx}>{m.id}</Text>{" "}
                  {selectedStatus?.def.id === currentProviderId && m.id === currentModel && (
                    <Text color={col.success}>✓ </Text>
                  )}
                  {selectedStatus?.def.id === suggestedForProvider && m.id === suggestedModel && (
                    <Text color={col.accent}>★ suggested </Text>
                  )}
                  <Text color={col.muted}>{meta}</Text>
                </Text>
              </Box>
            );
          })}
        </Box>
      )}

      <Text color={col.muted}>
        {mode === "providers"
          ? selectedStatus && !selectedStatus.configured && selectedStatus.def.requiresKey
            ? "Enter/K set API key · ↑↓ navigate · type to filter"
            : "↑↓ navigate · Enter choose provider · type to filter"
          : "↑↓ navigate · Enter select model · type to search"}
      </Text>
    </Box>
  );
}
