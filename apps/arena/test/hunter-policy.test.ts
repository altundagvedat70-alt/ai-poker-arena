import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentTelemetry, ExperimentConfigSchema, canonical, digest, promptSpec, ACTION_JSON_SCHEMA, type DecisionRecord } from "@arena/ai";
import { projectForAgent } from "@arena/projector";
import type { AgentView, LegalActions } from "@arena/protocol";
import { TableActor } from "../src/table/TableActor";
import { FakeScheduler } from "../src/table/scheduler";
import { DEFAULT_TABLE_CONFIG } from "../src/table/types";
import { decide, isLegal, readPot, readStacks, DEFAULT_HUNTER_PARAMETERS, HUNTER_POLICY_VERSION, type HunterParameters } from "../src/agents/hunter/policy";
import { HunterAgent, HUNTER_MODEL_ID, snapshotDigest, type HunterRecord } from "../src/agents/hunter/agent";
import { createDecisionMaker } from "../src/agents/factory";
import { decisionCategory } from "../src/benchmark/eligibility";
import { attachTournamentContext, buildHandContext } from "../src/championship/context";
import { nextPositions } from "../src/championship/positions";
import { planExperiment } from "../src/benchmark/plan";
import { MASTER, benchmarkConfig } from "./benchmark-helpers";
import { contextConfig, sitAndGoConfig } from "./sit-and-go-helpers";
import { headsUpConfig, elimination } from "./heads-up-helpers";

const P = DEFAULT_HUNTER_PARAMETERS;
const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const legal = (l: Partial<LegalActions> & { seat: number; toCall: number }): LegalActions => ({ canFold: l.toCall > 0, canCheck: l.toCall === 0, call: null, bet: null, raise: null, ...l });
/** A hand-written AgentView; defaults describe a six-handed preflop spot facing the blinds. */
function view(o: Partial<AgentView> & { hole?: [string, string]; position?: AgentView["you"]["position"]; stack?: number; streetBet?: number } = {}): AgentView {
  const { hole, position, stack, streetBet, ...rest } = o;
  return {
    handNo: 1, smallBlind: 1, bigBlind: 2, street: "preflop", board: [], pots: [],
    you: { seat: 0, position: position ?? "UTG", stack: stack ?? 200, streetBet: streetBet ?? 0, holeCards: hole ?? ["As", "Ad"] },
    seats: [1, 2, 3, 4, 5].map((seat, i) => ({ seat, position: (["HJ", "CO", "BTN", "SB", "BB"] as const)[i]!, stack: seat === 4 ? 199 : seat === 5 ? 198 : 200, streetBet: seat === 4 ? 1 : seat === 5 ? 2 : 0, status: "active" as const })),
    history: [{ street: "preflop", board: [], actions: [] }],
    legal: legal({ seat: 0, toCall: 2, call: { amount: 2, allIn: false }, raise: { min: 4, max: 200 } }),
    ...rest,
  };
}
const act = (v: AgentView, p: HunterParameters = P) => decide(v, p);

describe("Hunter stack and pot arithmetic", () => {
  it("computes heads-up effective stacks from both players' available and committed chips", () => {
    const v = view({ position: "BTN", stack: 300, streetBet: 50, seats: [{ seat: 1, position: "BB", stack: 900, streetBet: 150, status: "active" }],
      legal: legal({ seat: 0, toCall: 100, call: { amount: 100, allIn: false }, raise: { min: 250, max: 350 } }) });
    const s = readStacks(v);
    expect(s.opponents).toEqual([{ seat: 1, status: "active", streetEffective: 350, behindEffective: 300, handEffective: null }]);
    expect(s.atRisk).toBe(300);expect(s.effectiveBb).toBe(175);
    // The shorter side decides it, whichever side that is.
    expect(readStacks({ ...v, you: { ...v.you, stack: 2000 } }).opponents[0]!.streetEffective).toBe(1050);
  });
  it("keeps per-opponent effective stacks in multiway pots with an all-in player instead of using the largest stack", () => {
    const v = view({ street: "flop", board: ["Kh", "7s", "2d"], stack: 500, streetBet: 0, pots: [{ amount: 300, eligibleSeats: [0, 1, 2] }],
      seats: [{ seat: 1, position: "BTN", stack: 0, streetBet: 80, status: "all_in" }, { seat: 2, position: "BB", stack: 2000, streetBet: 200, status: "active" }],
      history: [{ street: "preflop", board: [], actions: [] }, { street: "flop", board: ["Kh", "7s", "2d"], actions: [] }],
      legal: legal({ seat: 0, toCall: 200, call: { amount: 200, allIn: false }, raise: { min: 400, max: 500 } }) });
    const s = readStacks(v);
    expect(s.opponents.map(o => [o.seat, o.streetEffective, o.behindEffective])).toEqual([[1, 80, 0], [2, 500, 500]]);
    expect(s.effectiveBb).toBe(250);expect(s.effectiveBb).not.toBe(2200 / 2);
    // Winnable: the main pot plus every street bet capped at what this call commits (80 + 200, own 0).
    expect(readPot(v)).toEqual({ toCall: 200, winnable: 580, odds: Math.round(200 / 780 * 10000) / 10000 });
  });
  it("caps pot odds for an all-in call for less and excludes side pots this seat cannot win", () => {
    const v = view({ street: "turn", board: ["Kh", "7s", "2d", "9c"], stack: 100, pots: [{ amount: 300, eligibleSeats: [0, 1, 2] }, { amount: 500, eligibleSeats: [1, 2] }],
      seats: [{ seat: 1, position: "BTN", stack: 600, streetBet: 400, status: "active" }, { seat: 2, position: "BB", stack: 0, streetBet: 0, status: "all_in" }],
      legal: legal({ seat: 0, toCall: 100, call: { amount: 100, allIn: true } }) });
    expect(readPot(v)).toEqual({ toCall: 100, winnable: 400, odds: 0.2 });
    expect(readStacks(v).opponents.map(o => o.streetEffective)).toEqual([100, 0]);
  });
  it("uses hand-level effective stacks when tournament context provides hand-start stacks", () => {
    const m = planExperiment(contextConfig(), MASTER), seats = m.schedule[0]!.seats;
    const hand = buildHandContext(m, seats, Object.fromEntries(seats.map((id, i) => [id, [10, 30, 20, 40, 10, 10][i]!])), 0, []);
    const base = view({ stack: 9, streetBet: 0, seats: [1, 2, 3, 4, 5].map(seat => ({ seat, position: (["HJ", "CO", "BTN", "SB", "BB"] as const)[seat - 1]!, stack: [30, 20, 40, 9, 8][seat - 1]!, streetBet: [0, 0, 0, 1, 2][seat - 1]!, status: "active" as const })),
      pots: [], you: { seat: 0, position: "UTG", stack: 10, streetBet: 0, holeCards: ["As", "Ad"] } });
    const v = attachTournamentContext(base, hand);
    expect(readStacks(v).opponents.map(o => o.handEffective)).toEqual([10, 10, 10, 10, 10]);expect(readStacks(v).effectiveBb).toBe(5);
  });
});

describe("Hunter preflop rules", () => {
  it("opens strong hands, folds weak ones and checks its option", () => {
    expect(act(view({ hole: ["As", "Ad"] })).intent).toEqual({ kind: "raise", amount: 5 });
    expect(act(view({ hole: ["7s", "2d"] })).intent).toEqual({ kind: "fold" });
    expect(act(view({ hole: ["7s", "2d"] })).diagnostics).toMatchObject({ mode: "preflop-open", reason: "fold-unopened", hand: { preflop: "weak" } });
    const bb = view({ hole: ["7s", "2d"], position: "BB", streetBet: 2, legal: legal({ seat: 0, toCall: 0, raise: { min: 4, max: 200 } }) });
    expect(act(bb).intent).toEqual({ kind: "check" });
    // Position widens the range: a playable hand folds early and opens on the button.
    expect(act(view({ hole: ["Ts", "9s"] })).intent).toEqual({ kind: "fold" });
    expect(act(view({ hole: ["Ts", "9s"], position: "BTN" })).intent.kind).toBe("raise");
    // Style shifts every threshold by one Chen point.
    expect(act(view({ hole: ["Ts", "9s"], position: "CO" }), { ...P, style: "tight" }).intent).toEqual({ kind: "fold" });
    expect(act(view({ hole: ["Ts", "9s"], position: "CO" }), { ...P, style: "loose" }).intent.kind).toBe("raise");
  });
  it("re-raises premium hands, calls strong ones with odds and folds the rest against a raise", () => {
    const facing = (hole: [string, string]) => view({ hole, position: "BTN", history: [{ street: "preflop", board: [], actions: [{ seat: 1, action: "raise", streetBet: 6, allIn: false }] }],
      seats: [{ seat: 1, position: "UTG", stack: 194, streetBet: 6, status: "active" }, { seat: 2, position: "SB", stack: 199, streetBet: 1, status: "active" }, { seat: 3, position: "BB", stack: 198, streetBet: 2, status: "active" }],
      legal: legal({ seat: 0, toCall: 6, call: { amount: 6, allIn: false }, raise: { min: 10, max: 200 } }) });
    expect(act(facing(["Ks", "Kd"])).intent).toEqual({ kind: "raise", amount: 18 });
    expect(act(facing(["Ks", "Qs"]))).toMatchObject({ intent: { kind: "call" }, diagnostics: { mode: "preflop-defend", reason: "call-raise" } });
    expect(act(facing(["Ah", "Jd"])).intent).toEqual({ kind: "fold" });
  });
  it("plays push/fold when short, by position and by the price of a shove", () => {
    const short = (hole: [string, string], position: AgentView["you"]["position"]) => view({ hole, position, stack: 16, seats: [{ seat: 1, position: "SB", stack: 100, streetBet: 1, status: "active" }, { seat: 2, position: "BB", stack: 100, streetBet: 2, status: "active" }],
      legal: legal({ seat: 0, toCall: 2, call: { amount: 2, allIn: false }, raise: { min: 4, max: 16 } }) });
    // KJo scores 7: inside the button's push range (6), outside UTG's (9).
    expect(act(short(["Ks", "Jd"], "BTN"))).toMatchObject({ intent: { kind: "all_in" }, diagnostics: { mode: "push-fold", reason: "push", effectiveBb: 8 } });
    expect(act(short(["Ks", "Jd"], "UTG")).intent).toEqual({ kind: "fold" });
    const shoved = view({ hole: ["Ah", "Qd"], position: "BB", stack: 14, streetBet: 2, history: [{ street: "preflop", board: [], actions: [{ seat: 1, action: "raise", streetBet: 40, allIn: true }] }],
      seats: [{ seat: 1, position: "BTN", stack: 0, streetBet: 40, status: "all_in" }], legal: legal({ seat: 0, toCall: 14, call: { amount: 14, allIn: true } }) });
    expect(act(shoved)).toMatchObject({ intent: { kind: "call" }, diagnostics: { mode: "push-fold", reason: "call-or-shove" } });
    expect(act({ ...shoved, you: { ...shoved.you, holeCards: ["Ah", "Jd"] } }).intent).toEqual({ kind: "fold" });
    expect(act({ ...shoved, you: { ...shoved.you, holeCards: ["7h", "2d"] } }).intent).toEqual({ kind: "fold" });
  });
  it("treats an imminent blind increase as extra pressure", () => {
    const m = planExperiment(contextConfig(), MASTER), seats = m.schedule[0]!.seats, stacks = Object.fromEntries(seats.map(id => [id, 20]));
    const calm = buildHandContext(m, seats, stacks, 0, []), pressured = buildHandContext(m, seats, stacks, 2, []);
    expect(calm.nextLevel!.handsUntil).toBe(3);expect(pressured.nextLevel).toMatchObject({ handsUntil: 1, bigBlind: 4 });
    const at = (hand: typeof calm) => {
      const v = view({ hole: ["Ks", "9d"], position: "BTN", stack: 20, seats: [1, 2, 3, 4, 5].map(seat => ({ seat, position: (["CO", "HJ", "SB", "BB", "UTG"] as const)[seat - 1]!, stack: seat === 3 ? 19 : seat === 4 ? 18 : 20, streetBet: seat === 3 ? 1 : seat === 4 ? 2 : 0, status: "active" as const })),
        legal: legal({ seat: 0, toCall: 2, call: { amount: 2, allIn: false }, raise: { min: 4, max: 20 } }) });
      return act(attachTournamentContext(v, hand), { ...P, pushFoldBb: 6 });
    };
    expect(at(calm).diagnostics).toMatchObject({ mode: "preflop-open", blindPressure: null, effectiveBb: 10 });
    expect(at(pressured).diagnostics).toMatchObject({ mode: "push-fold", blindPressure: { nextBigBlind: 4, handsUntil: 1 } });
  });
});

describe("Hunter postflop rules", () => {
  const flop = (hole: [string, string], board: string[], toCall: number, o: Partial<AgentView> = {}) => view({
    hole, street: "flop", board, position: "BTN", stack: 180, pots: [{ amount: 40, eligibleSeats: [0, 1] }],
    seats: [{ seat: 1, position: "BB", stack: 180 - toCall, streetBet: toCall, status: "active" }],
    history: [{ street: "preflop", board: [], actions: [{ seat: 0, action: "raise", streetBet: 6, allIn: false }, { seat: 1, action: "call", streetBet: 6, allIn: false }] }, { street: "flop", board, actions: toCall ? [{ seat: 1, action: "bet", streetBet: toCall, allIn: false }] : [] }],
    legal: toCall ? legal({ seat: 0, toCall, call: { amount: toCall, allIn: false }, raise: { min: 2 * toCall, max: 180 } }) : legal({ seat: 0, toCall: 0, bet: { min: 2, max: 180 } }), ...o });
  it("bets value, checks weak hands and folds air to a bet", () => {
    expect(act(flop(["Ac", "Kd"], ["Ah", "7s", "2d"], 0))).toMatchObject({ intent: { kind: "bet", amount: 24 }, diagnostics: { reason: "value-bet", hand: { relative: "strong", absolute: "One Pair" } } });
    expect(act(flop(["2c", "8d"], ["Ah", "7s", "2d"], 0)).intent).toEqual({ kind: "check" });
    expect(act(flop(["Kc", "Qd"], ["9h", "7s", "2d"], 30)).intent).toEqual({ kind: "fold" });
    // A dry flop as the preflop raiser heads-up: one small continuation bet with air.
    expect(act(flop(["Kc", "Qd"], ["9h", "4s", "2d"], 0)).diagnostics).toMatchObject({ reason: "continuation-bet" });
  });
  it("raises monsters, calls strong hands and prices draws by outs", () => {
    expect(act(flop(["7c", "7d"], ["7h", "Ks", "2d"], 20))).toMatchObject({ diagnostics: { reason: "value-raise", hand: { relative: "monster" } } });
    expect(act(flop(["Ac", "Kd"], ["Ah", "7s", "2d"], 20)).intent).toEqual({ kind: "call" });
    // Nine flush outs ≈ 36% on the flop: call a third-pot bet (odds 0.2), fold a big overbet (odds > 0.36).
    expect(act(flop(["Ah", "5h"], ["Kh", "9h", "2c"], 10)).diagnostics).toMatchObject({ reason: "call-draw-odds", potOdds: 0.1667 });
    expect(act(flop(["Ah", "5h"], ["Kh", "9h", "2c"], 100, { pots: [{ amount: 40, eligibleSeats: [0, 1] }] })).intent).toEqual({ kind: "fold" });
  });
  it("calls an all-in when pot-committed and goes all-in with value when the stack is small", () => {
    const committed = flop(["Qc", "8d"], ["Qh", "7s", "2d"], 30, { you: { seat: 0, position: "BTN", stack: 20, streetBet: 0, holeCards: ["Qc", "8d"] }, legal: legal({ seat: 0, toCall: 20, call: { amount: 20, allIn: true } }) });
    // Top pair, weak kicker: medium strength, but the remaining stack is a third of the pot.
    expect(act(committed)).toMatchObject({ intent: { kind: "call" }, diagnostics: { reason: "call-committed", hand: { relative: "medium" } } });
    const tiny = flop(["Ac", "Ad"], ["Ah", "7s", "2d"], 0, { you: { seat: 0, position: "BTN", stack: 15, streetBet: 0, holeCards: ["Ac", "Ad"] }, legal: legal({ seat: 0, toCall: 0, bet: { min: 2, max: 15 } }) });
    expect(act(tiny).intent).toEqual({ kind: "all_in" });
  });
});

/** Deal random hands on real tables and let Hunter act at every turn it gets. */
function fuzz(tables: number, seats: (t: number) => number, elimination: boolean) {
  const stats = { decisions: 0, allIn: 0, modes: new Set<string>(), streets: new Set<string>(), corrected: 0 };
  for (let t = 0; t < tables; t++) {
    const n = seats(t), h = (k: string) => Number.parseInt(hex(`${t}/${k}`).slice(0, 6), 16);
    const bb = 2 * (1 + (h("bb") % 4)), maxSeats = elimination ? 6 : n;
    const stacks = elimination ? Array.from({ length: 6 }, (_, s) => s < n ? bb + (h(`s${s}`) % (bb * 60)) : 0) : undefined;
    const alive = stacks?.flatMap((x, s) => x > 0 ? [s] : []) ?? [];
    const blinds = elimination ? nextPositions(6, alive, null, alive[h("btn") % alive.length]!) : undefined;
    const actor = new TableActor({ ...DEFAULT_TABLE_CONFIG, tableId: `f${t}`, name: "f", maxSeats, smallBlind: bb / 2, bigBlind: bb, buyIn: elimination ? 20 : bb * (2 + (h("buy") % 150)), aiAutoRebuy: false, elimination: elimination || undefined },
      { scheduler: new FakeScheduler(), seeds: () => hex(`seed/${t}`), ...(elimination ? { initialStacks: stacks, initialBlinds: blinds } : {}) });
    for (let s = 0; s < maxSeats; s++) if (!elimination || stacks![s]! > 0) actor.setSeatPolicy(s, { refill: { kind: "ai", agentId: `a${s}`, modelId: "x", label: "x" } });
    actor.start();
    const params: HunterParameters[] = [P, { pushFoldBb: 20, betFraction: 1, style: "loose" }, { pushFoldBb: 5, betFraction: 0.3, style: "tight" }];
    for (let i = 0; i < 200 && actor.openTurn; i++) {
      const turn = actor.openTurn, v = projectForAgent(actor.projectionSource(), turn.seat), p = params[(t + turn.seat) % 3]!;
      const a = decide(v, p), b = decide(structuredClone(v), p);
      expect(canonical(b)).toBe(canonical(a));
      expect(isLegal(a.intent, v.legal)).toBe(true);
      if (a.corrected) stats.corrected++;
      expect(actor.submitAction(turn.seat, a.intent, { source: "model", turnId: turn.turnId })).toMatchObject({ ok: true });
      stats.decisions++; stats.modes.add(a.diagnostics.mode); stats.streets.add(v.street); if (a.intent.kind === "all_in") stats.allIn++;
    }
    actor.stop();
  }
  return stats;
}

describe("Hunter on real tables", () => {
  it("always acts legally and identically for identical views in six-player games (equal and unequal stacks)", () => {
    const cash = fuzz(1500, t => 3 + (t % 4), false), tourney = fuzz(1500, t => 2 + (t % 5), true);
    for (const s of [cash, tourney]) {
      expect(s.corrected).toBe(0);expect(s.decisions).toBeGreaterThan(3000);expect(s.allIn).toBeGreaterThan(50);
      expect([...s.modes].sort()).toEqual(["postflop", "preflop-defend", "preflop-open", "push-fold"]);expect(s.streets.size).toBe(4);
    }
    console.info("hunter six-player fuzz", { cash: { ...cash, modes: [...cash.modes] }, tournament: { ...tourney, modes: [...tourney.modes] } });
  }, 120_000);
  it("acts legally heads-up, as button/small blind and big blind", () => {
    const s = fuzz(2000, () => 2, false);
    expect(s.corrected).toBe(0);expect(s.decisions).toBeGreaterThan(2000);expect(s.streets.size).toBe(4);
  }, 120_000);
  it("cannot be influenced by hidden opponent information: only the projected view reaches it", () => {
    const actor = new TableActor({ ...DEFAULT_TABLE_CONFIG, tableId: "iso", name: "iso", maxSeats: 6 }, { scheduler: new FakeScheduler(), seeds: () => hex("iso") });
    for (let s = 0; s < 6; s++) actor.setSeatPolicy(s, { refill: { kind: "ai", agentId: `a${s}`, modelId: "x", label: "x" } });
    actor.start();
    const seat = actor.openTurn!.seat, source = actor.projectionSource();
    // Replace every opponent's hidden cards in the server-side source: the agent's view does not change.
    const altered = { ...source, seats: source.seats.map(s => s.seat === seat || !s.holeCards ? s : { ...s, holeCards: ["2c", "3d"] as [string, string] }), handEvents: source.handEvents.filter(e => e.visibility.kind === "public" || e.visibility.seat === seat) };
    const a = projectForAgent(source, seat), b = projectForAgent(altered, seat);
    expect(b).toEqual(a);expect(canonical(decide(b, P))).toBe(canonical(decide(a, P)));
    actor.stop();
    // Hunter's code cannot reach the table, engine, database, projector or network.
    const dir = join(import.meta.dirname, "../src/agents/hunter");
    for (const file of readdirSync(dir)) {
      const imports = [...readFileSync(join(dir, file), "utf8").matchAll(/from\s+"([^"]+)"/g)].map(m => m[1]!);
      for (const i of imports) expect(["@arena/protocol", "@arena/ai", "./cards", "./policy"], `${file} imports ${i}`).toContain(i);
    }
  });
});

describe("HunterAgent decisions, records and certification", () => {
  const agentConfig = { id: "hunter", kind: "local" as const, policy: { name: "hunter" as const, version: "hunter-baseline-v1" as const, parameters: { ...P } } };
  const make = (now?: () => number) => { const telemetry = new AgentTelemetry(), records: DecisionRecord[] = []; telemetry.onRecord(r => records.push(r));
    return { agent: new HunterAgent("hunter", P, { telemetry, timeoutMs: 1000, configHash: digest(agentConfig), now }), records }; };
  const ctx = { tableId: "t", handId: "h", seat: 0, stateVersion: 3, turnId: "h:1" };
  it("records a local, prompt-free, cost-free decision with private diagnostics only", async () => {
    const { agent, records } = make(), v = view(), d = await agent.decide(v, ctx);
    expect(d).toMatchObject({ source: "model", fatal: false, intent: decide(v, P).intent });
    const r = records[0]!;
    expect(r).toMatchObject({ modelId: HUNTER_MODEL_ID, promptVersion: HUNTER_POLICY_VERSION, attempts: 0, reservedUsd: 0, reportedCostUsd: null, servedModel: null, provider: "local", publicRationale: "", reasoningText: null, rawContent: null, rated: true });
    expect(r.promptHash).toBe(snapshotDigest(v));expect(r.promptHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.parsed).toMatchObject({ policy: { name: "hunter", version: HUNTER_POLICY_VERSION, configHash: digest(agentConfig) }, snapshot: r.promptHash, intent: d.intent, diagnostics: { policyVersion: HUNTER_POLICY_VERSION } });
    expect(decisionCategory({ ...r, finalIntent: r.finalIntent }, agentConfig, { timeoutMs: 1000 })).toBe("valid-local");
    // Identical input, identical record (latency aside).
    const again = await make().agent.decide(v, ctx);expect(canonical({ ...again.record, latencyMs: 0 })).toBe(canonical({ ...r, latencyMs: 0 }));
  });
  it("times out, cancels and refuses unauthorized input through the existing fallback categories", async () => {
    const aborted = new AbortController();aborted.abort();
    const c1 = await make().agent.decide(view(), ctx, aborted.signal);
    expect(c1).toMatchObject({ source: "fallback_timeout", intent: { kind: "fold" } });expect(decisionCategory(c1.record, agentConfig)).toBe("timeout");
    let t = 0;const slow = make(() => (t += 2000));
    const c2 = await slow.agent.decide(view(), ctx);
    expect(c2).toMatchObject({ source: "fallback_timeout" });expect(slow.records[0]!.errorClass).toBe("timeout");
    // A view carrying anything outside the strict schema (e.g. an opponent's cards) is refused, not read.
    const c3 = await make().agent.decide({ ...view(), opponentCards: ["Kh", "Kd"] } as unknown as AgentView, ctx);
    expect(c3).toMatchObject({ source: "fallback_error", intent: { kind: "fold" } });expect(c3.record.errorClass).toBe("invalid_schema");
    expect(decisionCategory(c3.record, agentConfig)).toBe("fallback");
  });
  it("certifies valid-local only when policy identity, snapshot, deadline and executed action all match", async () => {
    const { records } = make(), base = (await make().agent.decide(view(), ctx)).record, limits = { timeoutMs: 1000 };void records;
    const cat = (r: Partial<DecisionRecord>, a: typeof agentConfig = agentConfig) => decisionCategory({ ...base, ...r }, a, limits);
    expect(cat({})).toBe("valid-local");
    const parsed = base.parsed as HunterRecord;
    expect(cat({ parsed: { ...parsed, policy: { ...parsed.policy, configHash: "0".repeat(64) } } })).toBe("invalid");
    expect(cat({}, { ...agentConfig, policy: { ...agentConfig.policy, parameters: { ...P, betFraction: 0.9 } } })).toBe("invalid");
    expect(cat({ promptVersion: "hunter-baseline-v0" })).toBe("invalid");
    expect(cat({ promptHash: "1".repeat(64) })).toBe("invalid");
    expect(cat({ finalIntent: { kind: "call" } })).toBe("invalid");
    expect(cat({ latencyMs: 1001 })).toBe("invalid");
    expect(cat({ servedModel: "vendor/model" })).toBe("invalid");
    expect(cat({ source: "corrected" })).toBe("corrected");expect(cat({ source: "fallback_timeout" })).toBe("timeout");expect(cat({ source: "fallback_budget" })).toBe("fallback");
    // LLM categories are untouched.
    const llm = benchmarkConfig().agents[0]!;
    expect(decisionCategory({ source: "model", errorClass: null, servedModel: llm.model.id }, llm)).toBe("valid-model");
    expect(decisionCategory({ source: "model", errorClass: null, servedModel: null }, llm)).toBe("provider-unverified");
  });
  it("is built by the provider-independent factory alongside LLM agents", () => {
    const telemetry = new AgentTelemetry(), built = createDecisionMaker(agentConfig, { telemetry, timeoutMs: 1000, llm: {} as never });
    expect(built).toMatchObject({ agentId: "hunter", modelId: "local/hunter-baseline-v1" });expect(built.maker).toBeInstanceOf(HunterAgent);
  });
});

describe("local agents in immutable configurations", () => {
  const local = (id: string, parameters: Partial<HunterParameters> = {}) => ({ id, kind: "local" as const, policy: { name: "hunter" as const, version: "hunter-baseline-v1" as const, parameters: { ...P, ...parameters } } });
  it("accepts Hunter in every format, rejects bad policy entries, and leaves LLM configurations byte-identical", () => {
    const six = benchmarkConfig(), hu = headsUpConfig(elimination("best-of", 3), 2, 4);
    expect(ExperimentConfigSchema.parse(six)).toEqual(six);
    expect(() => ExperimentConfigSchema.parse({ ...six, agents: [local("hunter"), ...six.agents.slice(1)] })).not.toThrow();
    expect(() => ExperimentConfigSchema.parse({ ...hu, agents: [local("h1"), local("h2", { style: "tight" })] })).not.toThrow();
    for (const bad of [{ ...local("x"), policy: { ...local("x").policy, version: "hunter-v9" } }, { ...local("x"), policy: { ...local("x").policy, parameters: { ...P, pushFoldBb: 0 } } },
      { ...local("x"), policy: { ...local("x").policy, parameters: { ...P, secret: 1 } } }, { ...local("x"), kind: "hybrid" }, { ...local("x"), model: six.agents[0]!.model }])
      expect(() => ExperimentConfigSchema.parse({ ...six, agents: [bad, ...six.agents.slice(1)] })).toThrow();
    const p = promptSpec("six-max-tournament-context");
    expect(planExperiment({ ...contextConfig(), agents: [local("hunter"), ...contextConfig().agents.slice(1)] }, MASTER).design).toBe("six-max-sit-and-go-v1");
    expect(() => ExperimentConfigSchema.parse({ ...sitAndGoConfig(), agents: [local("hunter"), ...sitAndGoConfig().agents.slice(1)] })).toThrow(/six-max-tournament-v2/);
    expect(() => ExperimentConfigSchema.parse({ ...sitAndGoConfig(), agents: [0, 1, 2, 3, 4, 5].map(i => local(`h${i}`)) })).not.toThrow();
    void p; void ACTION_JSON_SCHEMA;
  });
  it("keeps every existing prompt byte-for-byte", () => {
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    expect([undefined, "heads-up-cash", "heads-up-elimination", "six-max-tournament"].map(m => sha(promptSpec(m as never).system))).toEqual([
      "20b6f1731837fe3917f004a3ca574a879c7065e38e10cd7893660321b4b9c60e", "06fc8ac64a5a1751686e2f667d963b463e0dfe83658183c57a97d8e6087d26cc",
      "cd1c8373c94d74cc352d65cecef0d51b185e6c788f416bdd06199b1b9d3ba1c4", "f216f08a28ae290a4e00e5e9d057dfcabfba944c703f6e9fa5e75b1adb0e6e81"]);
  });
});
