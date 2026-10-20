import { randomUUID } from "node:crypto";
import { AgentTelemetry, BudgetManager, PokerAgent, type ModelConfig, type DecisionBudget } from "@arena/ai";
import type { ArenaDb } from "@arena/db";
import { PostgresBudget } from "../accounting/PostgresBudget";
import type { TableLease } from "./ownership";
import { startMockOpenRouter } from "@arena/mock-openrouter";
import { projectForAgent } from "@arena/projector";
import { CheckedClient, InformationCheck, LIMITS } from "../runs/shared";
import { TableActor } from "../table/TableActor";
import { FakeScheduler } from "../table/scheduler";
import { DEFAULT_TABLE_CONFIG } from "../table/types";

/*
 * Model check: one decision from one lineup seat's model on a freshly dealt
 * sample hand, through the same agent, validator and information check as a
 * game. It answers "does this model return a legal poker action with these
 * settings?" before a game is played with it.
 *
 * Practice uses the local mock (free). Live sends one real request (plus at
 * most the agent's own retry and repair), billed to the key: it is reserved
 * against the authoritative PostgreSQL account and capped at the lineup's per-decision cap.
 */

export const PROBE_CONFIRMATION_PHRASE = "RUN MODEL CHECK";

export interface ProbeResult {
  modelId: string;
  label: string;
  mode: "practice" | "live";
  /** The model's own answer was a legal action (possibly normalized). */
  legal: boolean;
  source: string;
  action: string;
  attempts: number;
  latencyMs: number;
  costUsd: number | null;
  errorClass: string | null;
  servedModel: string | null;
  provider: string | null;
  publicRationale: string;
  leaks: number;
}

export async function probeModel(o: {
  model: ModelConfig;
  mode: "practice" | "live";
  apiKey?: string;
  ledgerPath: string;
  db?: ArenaDb;
  lease?: TableLease;
  maxPerDecisionUsd: number;
  timeoutMs: number;
  seats: readonly ModelConfig[];
}): Promise<ProbeResult> {
  if (o.mode === "live" && (!o.db || !o.lease)) throw new Error("Live model checks require persistence and ownership");
  let durable: PostgresBudget | null = null;
  const scheduler = new FakeScheduler();
  const actor = new TableActor({ ...DEFAULT_TABLE_CONFIG, tableId: "model-check", name: "model check" }, { scheduler });
  o.seats.forEach((m, seat) => actor.setSeatPolicy(seat, { refill: { kind: "ai", agentId: `check-${seat}`, modelId: m.id, label: m.label } }));
  actor.start();
  const mock = o.mode === "practice" ? await startMockOpenRouter({ apiKey: "practice-mock-key", costPerRequest: 0, behavior: () => ({ kind: "legal" }) }) : null;
  try {
    const seat = actor.openTurn!.seat;
    const info = new InformationCheck(actor);
    const view = projectForAgent(actor.projectionSource(), seat);
    info.view(seat, view);
    const client = new CheckedClient(mock ? { apiKey: "practice-mock-key", baseUrl: mock.url, appTitle: "AI Poker Arena" } : { apiKey: o.apiKey!, appTitle: "AI Poker Arena" }, info);
    const budget: DecisionBudget =
      o.mode === "live"
        ? (durable = await PostgresBudget.open(o.db!, o.lease!, o.maxPerDecisionUsd, o.maxPerDecisionUsd))
        : new BudgetManager({ totalUsd: LIMITS.budgetUsd, maxPerDecisionUsd: o.maxPerDecisionUsd });
    const agent = new PokerAgent("model-check", o.model, { client, budget, telemetry: new AgentTelemetry(), timeoutMs: o.timeoutMs, dataCollection: "deny", ...(o.mode === "live" ? { beforeDispatch: () => o.lease!.assertOwner() } : {}) });
    const d = await agent.decide(view, { tableId: "model-check", handId: "model-check", seat, stateVersion: 0, turnId: `check-${randomUUID()}` });
    const r = d.record;
    if (durable) await durable.recordDecision(r);
    const cost = r.reportedCostUsd ?? r.estimatedCostUsd;
    return {
      modelId: o.model.id,
      label: o.model.label,
      mode: o.mode,
      legal: d.source === "model" || d.source === "corrected",
      source: d.source,
      action: d.intent.kind + ("amount" in d.intent && d.intent.amount !== undefined ? ` ${d.intent.amount}` : ""),
      attempts: r.attempts,
      latencyMs: r.latencyMs,
      costUsd: o.mode === "live" ? (cost ?? null) : 0,
      errorClass: r.errorClass,
      servedModel: r.servedModel,
      provider: r.provider,
      publicRationale: r.publicRationale.slice(0, 300),
      leaks: info.leaks.length,
    };
  } finally {
    actor.stop();
    await durable?.close();
    await mock?.close();
  }
}
