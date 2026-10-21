import { afterEach, describe, expect, it } from "vitest";
import { AgentTelemetry, BudgetManager, ModelRegistry, OpenRouterClient } from "@arena/ai";
import { startMockOpenRouter } from "@arena/mock-openrouter";
import models from "../../../config/models.json";
import { Harness, human } from "./helpers";
import { AgentManager, DEFAULT_TABLE_CONFIG, RealScheduler, RunStatusReporter, TableActor, buildRoster, formatRunStatus, type RunStatusSnapshot } from "../src";

/*
 * Live run status over a real-time table with six agents on the mock
 * OpenRouter: one model always times out, so fallbacks must show up.
 */

const KEY = "fake-test-key-2222";
const registry = ModelRegistry.fromJson(models);
const SLOW = "qwen/qwen3.8-flash";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

describe("RunStatusReporter", () => {
  it("attributes takeover hands to their actual human participant instead of the original AI", () => {
    const h = new Harness({tableId:"attribution"}).withAis([0,1,2,3,4,5]);
    h.actor.setSeatPolicy(0,{claimable:true});
    const reporter = new RunStatusReporter({runId:"attribution",mode:"mock",handsRequested:3,sessionCapUsd:null,actor:h.actor,telemetry:new AgentTelemetry(),budget:new BudgetManager({totalUsd:5,maxPerDecisionUsd:.02}),modelAt:seat=>`vendor/model-${seat}`,write(){}});
    h.actor.start();
    expect(h.actor.requestSeat(0,human("ada"))).toEqual({ok:true});
    h.playHands(3); h.actor.stop();
    const result=reporter.finish("completed","test");
    expect(result.decisions.byModel["vendor/model-0"]!.hands).toBe(1);
    expect(result.decisions.byModel["human:user-ada"]!.hands).toBe(2);
    expect(Object.values(result.decisions.byModel).reduce((n,s)=>n+s.netChips,0)).toBe(0);
  });

  it("prevents human takeover when a benchmark seat is not claimable", () => {
    const h=new Harness().withAis([0,1,2,3,4,5]);h.actor.start();
    expect(h.actor.requestSeat(0,human("ada"))).toMatchObject({ok:false});
    h.actor.stop();
  });
  it("tracks hands, decisions, fallbacks, chips and costs, and never carries cards, prompts or keys", async () => {
    const mock = await startMockOpenRouter({ apiKey: KEY, costPerRequest: 0.0001, seed: 5 });
    mock.setBehavior((r) => (r.model === SLOW ? { kind: "slow", delayMs: 2_000 } : { kind: "legal" }));
    const telemetry = new AgentTelemetry();
    const budget = new BudgetManager({ totalUsd: 5, maxPerDecisionUsd: 0.02, sessionCapUsd: 0.25 });
    const roster = buildRoster({ seats: registry.defaultSeats(), client: new OpenRouterClient({ apiKey: KEY, baseUrl: mock.url }), budget, telemetry, timeoutMs: 300, dataCollection: "deny" });
    const scheduler = new RealScheduler();
    const actor = new TableActor(
      { ...DEFAULT_TABLE_CONFIG, tableId: "status-test", name: "status", agentTimeoutMs: 300, agentGraceMs: 500, interHandMs: 1 },
      { scheduler },
    );
    const snapshots: RunStatusSnapshot[] = [];
    const reporter = new RunStatusReporter({
      runId: "status-test",
      mode: "mock",
      handsRequested: 4,
      sessionCapUsd: 0.25,
      actor,
      telemetry,
      budget,
      modelAt: (seat) => roster.occupants[seat]!.modelId,
      information: () => ({ viewsChecked: 0, promptsChecked: 0, leaks: 0 }),
      write: (s) => snapshots.push(structuredClone(s)),
      minIntervalMs: 20,
    });
    let ended = 0;
    actor.subscribe({ handEnded: () => void (++ended >= 4 && queueMicrotask(() => actor.pause("hand limit reached"))) });
    const manager = new AgentManager({ actor, scheduler, agentFor: roster.agentFor, minThinkDisplayMs: 0 });
    manager.start();
    roster.occupants.forEach((occupant, seat) => actor.setSeatPolicy(seat, { refill: occupant }));
    cleanups.push(async () => {
      manager.stop();
      actor.stop();
      await manager.idle();
      await mock.close();
    });
    actor.start();
    const deadline = Date.now() + 60_000;
    while (actor.tableStatus !== "paused" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    await manager.idle();
    const final = reporter.finish("completed", "hand limit reached");

    // Updated throughout the run, never going backwards.
    expect(snapshots.length).toBeGreaterThan(8);
    for (let i = 1; i < snapshots.length; i++) {
      expect(snapshots[i]!.completedHands).toBeGreaterThanOrEqual(snapshots[i - 1]!.completedHands);
      expect(snapshots[i]!.decisions.total).toBeGreaterThanOrEqual(snapshots[i - 1]!.decisions.total);
    }
    expect(new Set(snapshots.map((s) => s.completedHands)).size).toBe(5); // 0, 1, 2, 3, 4
    expect(snapshots.some((s) => s.state === "running" && s.currentHand !== null && s.lastAction !== null)).toBe(true);

    expect(final).toMatchObject({ state: "completed", stopReason: "hand limit reached", completedHands: 4, currentHand: null });
    expect(final.chips).toMatchObject({ audits: 4, allBalanced: true, integrityViolations: 0 });
    expect(final.decisions.total).toBe(telemetry.records.length);
    const slow = final.decisions.byModel[SLOW]!;
    expect(slow.timeouts).toBeGreaterThan(0);
    expect(slow.fallbacks).toBe(slow.decisions);
    expect(final.decisions.fallbacks).toBe(slow.fallbacks);
    expect(final.cost.reportedUsd).toBeGreaterThan(0);
    // Timed-out requests are charged at their reservation, so the budget charge exceeds what was reported.
    expect(final.cost.estimatedUsd).toBeGreaterThan(final.cost.reportedUsd);
    expect(final.cost).toMatchObject({ sessionCapUsd: 0.25, refused: 0 });

    // Nothing sensitive, in any snapshot or in the printed form.
    for (const text of [...snapshots.map((s) => JSON.stringify(s)), formatRunStatus(final)]) {
      expect(text).not.toMatch(/"[2-9TJQKA][shdc]"/);
      expect(text).not.toMatch(/\b[2-9TJQKA][shdc]\b/);
      expect(text).not.toContain(KEY);
      for (const word of ["holeCards", "board", "messages", "prompt\"", "rationale", "rawContent", "seed"]) expect(text).not.toContain(word);
    }
  }, 90_000);
});
