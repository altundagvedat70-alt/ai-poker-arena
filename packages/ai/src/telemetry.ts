import type { ActionIntent, ActionSource } from "@arena/protocol";
import type { ErrorClass } from "./client";

/** Everything known about one decision. Contains no hole cards and no prompt text. */
export interface DecisionRecord {
  modelId: string;
  agentId: string;
  tableId: string;
  handId: string;
  seat: number;
  street: string;
  stateVersion: number;
  turnId: string;
  promptVersion: string;
  promptHash: string;
  /** The model's raw reply (first successful attempt), for audit. May mention its own cards. */
  rawContent: string | null;
  parsed: unknown;
  finalIntent: ActionIntent;
  source: ActionSource;
  /** Why the decision did not come straight from the model, if it did not. */
  errorClass: ErrorClass | "invalid_json" | "invalid_schema" | "empty" | "illegal" | "truncated" | "budget" | "model_mismatch" | null;
  notes: string[];
  attempts: number;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  cachedTokens: number | null;
  /** What was reserved before the request(s). */
  reservedUsd: number;
  /** OpenRouter-reported cost (`usage.cost`), summed over attempts. */
  reportedCostUsd: number | null;
  /** Our estimate from reported tokens and configured prices. */
  estimatedCostUsd: number | null;
  generationId: string | null;
  servedModel: string | null;
  provider: string | null;
  /** Counts toward model comparisons: served by the requested model, no fallback. */
  rated: boolean;
  publicRationale: string;
  /** The model's own reasoning text, when the provider returned it. May mention its own cards. */
  reasoningText: string | null;
}

export interface ModelStats {
  modelId: string;
  decisions: number;
  bySource: Record<string, number>;
  errors: Record<string, number>;
  attempts: number;
  latency: { p50: number; p95: number; max: number };
  tokens: { prompt: number; completion: number; reasoning: number; cached: number };
  cost: { reportedUsd: number; estimatedUsd: number; reservedUsd: number };
  modelMismatches: number;
}

/**
 * In-process telemetry. Every decision is kept (for the verification
 * report) and forwarded to listeners such as the database recorder.
 */
export class AgentTelemetry {
  readonly records: DecisionRecord[] = [];
  private readonly listeners: ((r: DecisionRecord) => void)[] = [];

  onRecord(listener: (r: DecisionRecord) => void): void {
    this.listeners.push(listener);
  }

  record(r: DecisionRecord): void {
    this.records.push(r);
    for (const l of this.listeners) l(r);
  }

  statsByModel(): ModelStats[] {
    const groups = new Map<string, DecisionRecord[]>();
    for (const r of this.records) groups.set(r.modelId, [...(groups.get(r.modelId) ?? []), r]);
    return [...groups].map(([modelId, rs]) => {
      const latencies = rs.map((r) => r.latencyMs).sort((a, b) => a - b);
      const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))] ?? 0;
      const count = (key: (r: DecisionRecord) => string | null) =>
        rs.reduce<Record<string, number>>((acc, r) => {
          const k = key(r);
          if (k) acc[k] = (acc[k] ?? 0) + 1;
          return acc;
        }, {});
      const sum = (f: (r: DecisionRecord) => number | null) => rs.reduce((a, r) => a + (f(r) ?? 0), 0);
      return {
        modelId,
        decisions: rs.length,
        bySource: count((r) => r.source),
        errors: count((r) => r.errorClass),
        attempts: sum((r) => r.attempts),
        latency: { p50: pct(0.5), p95: pct(0.95), max: latencies.at(-1) ?? 0 },
        tokens: {
          prompt: sum((r) => r.promptTokens),
          completion: sum((r) => r.completionTokens),
          reasoning: sum((r) => r.reasoningTokens),
          cached: sum((r) => r.cachedTokens),
        },
        cost: { reportedUsd: sum((r) => r.reportedCostUsd), estimatedUsd: sum((r) => r.estimatedCostUsd), reservedUsd: sum((r) => r.reservedUsd) },
        modelMismatches: rs.filter((r) => r.errorClass === "model_mismatch").length,
      };
    });
  }
}
