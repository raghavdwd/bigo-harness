import type { EpisodeRecord } from "./episodes.js";

export interface ModelStats {
  provider: string;
  model: string;
  runs: number;
  successes: number;
  successRate: number;
  totalTokens: number;
  avgTokens: number;
  totalCostUsd?: number;
  avgCostUsd?: number;
}

export function summarizeModelStats(episodes: EpisodeRecord[]): ModelStats[] {
  const byKey = new Map<string, ModelStats & { costSum: number; costCount: number }>();
  for (const e of episodes) {
    const provider = e.provider ?? "?";
    const model = e.model ?? "?";
    const key = `${provider}/${model}`;
    const cur =
      byKey.get(key) ??
      ({
        provider,
        model,
        runs: 0,
        successes: 0,
        successRate: 0,
        totalTokens: 0,
        avgTokens: 0,
        costSum: 0,
        costCount: 0,
      } as ModelStats & { costSum: number; costCount: number });
    cur.runs++;
    if (e.outcome === "completed") cur.successes++;
    cur.totalTokens += e.promptTokens + e.completionTokens;
    if (e.costUsd !== undefined) {
      cur.costSum += e.costUsd;
      cur.costCount++;
    }
    byKey.set(key, cur);
  }
  return [...byKey.values()]
    .map(({ costSum, costCount, ...s }) => ({
      ...s,
      successRate: s.runs ? s.successes / s.runs : 0,
      avgTokens: s.runs ? Math.round(s.totalTokens / s.runs) : 0,
      ...(costCount ? { totalCostUsd: costSum, avgCostUsd: costSum / costCount } : {}),
    }))
    .sort((a, b) => b.successRate - a.successRate || a.totalTokens - b.totalTokens);
}

/** Best model for a provider from history (needs ≥2 runs), else undefined. */
export function suggestModelForProvider(
  episodes: EpisodeRecord[],
  providerId: string,
): string | undefined {
  const candidates = summarizeModelStats(episodes).filter(
    (s) => s.provider === providerId && s.runs >= 2,
  );
  if (!candidates.length) return undefined;
  candidates.sort(
    (a, b) =>
      b.successRate - a.successRate ||
      (a.avgCostUsd ?? Number.POSITIVE_INFINITY) - (b.avgCostUsd ?? Number.POSITIVE_INFINITY) ||
      a.avgTokens - b.avgTokens,
  );
  return candidates[0].model;
}

export function formatStatsTable(episodes: EpisodeRecord[]): string {
  const stats = summarizeModelStats(episodes);
  if (!stats.length) return "(no episodes recorded yet)";
  return stats
    .map(
      (s) =>
        `${s.provider}/${s.model}: ${s.successes}/${s.runs} completed (${Math.round(s.successRate * 100)}%), avg ${s.avgTokens} tok${s.avgCostUsd !== undefined ? `, avg $${s.avgCostUsd.toFixed(4)}` : ""}`,
    )
    .join("\n");
}
