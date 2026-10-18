import { afterEach, describe, expect, it } from "vitest";
import { AgentTelemetry, BudgetManager, ModelRegistry, OpenRouterClient, type AgentDecision } from "@arena/ai";
import { startMockOpenRouter, type Behavior, type MockOpenRouter } from "@arena/mock-openrouter";
import models from "../../../config/models.json";
import {
  AgentManager,
  DEFAULT_TABLE_CONFIG,
  RealScheduler,
  TableActor,
  buildRoster,
  type HandEndRecord,
  type HandStartRecord,
} from "../src";

/*
 * M2 integration: six PokerAgents on a live TableActor, talking HTTP to the
 * mock OpenRouter server in real time. No real model is called.
 */

const KEY = "fake-test-key-1111";
const registry = ModelRegistry.fromJson(models);

interface Run {
  actor: TableActor;
  manager: AgentManager;
  mock: MockOpenRouter;
  telemetry: AgentTelemetry;
  budget: BudgetManager;
  started: HandStartRecord[];
  ended: HandEndRecord[];
  decisions: { decision: AgentDecision; outcome: string }[];
  integrity: unknown[];
  faults: unknown[];
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function startTable(opts: { behavior?: (model: string, n: number) => Behavior; budgetUsd?: number; timeoutMs?: number; cost?: number } = {}): Promise<Run> {
  const mock = await startMockOpenRouter({ apiKey: KEY, costPerRequest: opts.cost ?? 0.00005, seed: 3 });
  if (opts.behavior) mock.setBehavior((r) => opts.behavior!(r.model, r.n));
  const telemetry = new AgentTelemetry();
  const budget = new BudgetManager({ totalUsd: opts.budgetUsd ?? 5, maxPerDecisionUsd: 0.02 });
  const timeoutMs = opts.timeoutMs ?? 2_000;
  const roster = buildRoster({
    seats: registry.defaultSeats(),
    client: new OpenRouterClient({ apiKey: KEY, baseUrl: mock.url }),
    budget,
    telemetry,
    timeoutMs,
    dataCollection: "deny",
  });
  const scheduler = new RealScheduler();
  const actor = new TableActor(
    { ...DEFAULT_TABLE_CONFIG, tableId: `ai-${Math.random().toString(36).slice(2)}`, name: "AI table", agentTimeoutMs: timeoutMs, agentGraceMs: 500, interHandMs: 1 },
    { scheduler },
  );
  const run: Run = { actor, manager: null as unknown as AgentManager, mock, telemetry, budget, started: [], ended: [], decisions: [], integrity: [], faults: [] };
  actor.subscribe({
    handStarted: (r) => run.started.push(r),
    handEnded: (r) => run.ended.push(r),
    integrityViolation: (v) => run.integrity.push(v),
    engineFault: (f) => run.faults.push(f),
  });
  run.manager = new AgentManager({ actor, scheduler, agentFor: roster.agentFor, minThinkDisplayMs: 0, onDecision: (decision, outcome) => run.decisions.push({ decision, outcome }) });
  run.manager.start();
  roster.occupants.forEach((occupant, seat) => actor.setSeatPolicy(seat, { refill: occupant }));
  cleanups.push(async () => {
    run.manager.stop();
    actor.stop();
    await run.manager.idle();
    await mock.close();
  });
  return run;
}

async function until(cond: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("six AI agents on a table (mocked inference)", () => {
  it("play 100 complete hands with only legal actions and conserved chips", async () => {
    const run = await startTable();
    run.actor.start();
    await until(() => run.ended.length >= 100, 60_000);
    run.actor.pause();
    await until(() => run.actor.tableStatus === "paused", 10_000);
    await run.manager.idle();

    expect(run.integrity).toEqual([]);
    expect(run.faults).toEqual([]);
    for (const hand of run.ended) expect(hand.participants.reduce((a, p) => a + p.net, 0)).toBe(0);
    expect(run.actor.chipAudit().balanced).toBe(true);
    // Every decision came from the model and was applied by the actor.
    const sources = new Set(run.decisions.map((d) => d.decision.source));
    expect([...sources].every((s) => s === "model" || s === "corrected")).toBe(true);
    expect(run.decisions.every((d) => d.outcome === "applied")).toBe(true);
    // All six models were asked.
    expect(new Set(run.mock.requests.map((r) => r.model))).toEqual(new Set(registry.defaultSeats().map((m) => m.id)));
  }, 90_000);

  it("send each model only its own seat's cards, public information and no identities", async () => {
    const run = await startTable();
    run.actor.start();
    await until(() => run.ended.length >= 30, 30_000);
    run.actor.pause();
    await run.manager.idle();

    const handsByNo = new Map(run.started.map((h) => [h.handNo, h]));
    const seatOfModel = new Map(registry.defaultSeats().map((m, seat) => [m.id, seat]));
    const labels = registry.defaultSeats().map((m) => m.label);
    let checked = 0;
    for (const req of run.mock.requests) {
      const text = req.body.messages.map((m) => m.content).join("\n");
      const handNo = Number(/HAND #(\d+)/.exec(text)?.[1]);
      const hand = handsByNo.get(handNo);
      if (!hand) continue;
      const seat = seatOfModel.get(req.model)!;
      // Independence: the request's own seat matches the model's seat.
      expect(text).toContain(`You: Seat ${seat} `);
      const own = hand.participants.find((p) => p.seat === seat)!.holeCards;
      expect(text).toContain(`Hole: ${own.join(" ")}`);
      // No other seat's hole card appears anywhere, as a standalone card token.
      for (const p of hand.participants.filter((x) => x.seat !== seat)) {
        for (const card of p.holeCards) expect(text).not.toMatch(new RegExp(`(?<![A-Za-z0-9])${card}(?![A-Za-z0-9])`));
      }
      // Opponents carry no names, labels or model IDs; no other agent's messages.
      for (const other of registry.defaultSeats().filter((m) => m.id !== req.model)) expect(text).not.toContain(other.id);
      for (const label of labels) expect(text).not.toContain(label);
      expect(req.body.messages.filter((m) => m.role === "assistant")).toHaveLength(0);
      checked++;
    }
    expect(checked).toBeGreaterThan(100);
  }, 60_000);

  it("keep playing when a model times out: fallback actions within the deadline", async () => {
    const slowModel = "deepseek/deepseek-v4-flash";
    const run = await startTable({
      timeoutMs: 300,
      behavior: (model) => (model === slowModel ? { kind: "slow", delayMs: 5_000 } : { kind: "legal" }),
    });
    run.actor.start();
    await until(() => run.ended.length >= 10, 60_000);
    run.actor.pause();
    await run.manager.idle();
    const slow = run.decisions.filter((d) => d.decision.record.modelId === slowModel);
    expect(slow.length).toBeGreaterThan(0);
    for (const d of slow) {
      expect(d.decision.source).toBe("fallback_timeout");
      expect(d.decision.record.latencyMs).toBeLessThan(1_000);
    }
    expect(run.integrity).toEqual([]);
  }, 90_000);

  it("stop calling models once the budget cannot cover a request, and pause the table", async () => {
    // Mock cost per request stays below every model's reservation, as a real
    // provider's would (the reservation is the worst case for the request).
    const run = await startTable({ budgetUsd: 0.03, cost: 0.0005 });
    run.actor.start();
    await until(() => run.actor.tableStatus === "paused", 60_000);
    await run.manager.idle();
    const snap = run.budget.snapshot();
    expect(snap.spentUsd).toBeLessThanOrEqual(0.03);
    expect(snap.overrunUsd).toBe(0);
    expect(run.decisions.some((d) => d.decision.source === "fallback_budget")).toBe(true);
    // After the first refusal, no further requests reach the provider.
    const firstRefusal = run.decisions.findIndex((d) => d.decision.source === "fallback_budget");
    const requestsAfter = run.decisions.slice(firstRefusal).filter((d) => d.decision.record.attempts > 0);
    expect(requestsAfter.every((d) => d.decision.source !== "fallback_budget")).toBe(true);
    expect(run.integrity).toEqual([]);
  }, 60_000);

  it("pause the table when the provider refuses for credits, without freezing the hand", async () => {
    const run = await startTable({ behavior: () => ({ kind: "status", status: 402 }) });
    run.actor.start();
    await until(() => run.actor.tableStatus === "paused", 30_000);
    await run.manager.idle();
    expect(run.ended.length).toBeGreaterThanOrEqual(1); // the hand in progress finished on fallbacks
    expect(run.decisions.every((d) => d.decision.fatal)).toBe(true);
  }, 60_000);

  it("survive a mix of every failure mode with all hands completed", async () => {
    const modes: Behavior[] = [
      { kind: "legal" },
      { kind: "fenced" },
      { kind: "invalid_json" },
      { kind: "illegal" },
      { kind: "out_of_range" },
      { kind: "status", status: 429, retryAfterSec: 0 },
      { kind: "status", status: 502 },
      { kind: "truncated" },
      { kind: "no_cost" },
      { kind: "slow", delayMs: 600 },
    ];
    const run = await startTable({ timeoutMs: 400, behavior: (_m, n) => modes[(n * 7) % modes.length]! });
    run.actor.start();
    await until(() => run.ended.length >= 25, 90_000);
    run.actor.pause();
    await run.manager.idle();
    expect(run.integrity).toEqual([]);
    expect(run.faults).toEqual([]);
    expect(run.actor.chipAudit().balanced).toBe(true);
    const bySource = run.telemetry.statsByModel().reduce<Record<string, number>>((acc, s) => {
      for (const [k, v] of Object.entries(s.bySource)) acc[k] = (acc[k] ?? 0) + v;
      return acc;
    }, {});
    expect(Object.keys(bySource).length).toBeGreaterThan(2);
  }, 120_000);
});
