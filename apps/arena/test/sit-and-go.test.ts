import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ACTION_JSON_SCHEMA, ExperimentConfigSchema, promptSpec } from "@arena/ai";
import { seedCommitment } from "@arena/engine-adapter";
import { TableActor } from "../src/table/TableActor";
import { FakeScheduler } from "../src/table/scheduler";
import { DEFAULT_TABLE_CONFIG } from "../src/table/types";
import { blockSeed, canonical, digest, planExperiment, rotationsPerBlock, verifyManifest, type ExperimentManifest } from "../src/benchmark/plan";
import { analyzeResults, type ResultRow } from "../src/benchmark/statistics";
import type { TrialResult } from "../src/benchmark/result";
import { blindLevel } from "../src/championship/state";
import { nextPositions, type HandPositions } from "../src/championship/positions";
import { tournamentOutcome, tournamentProgress, type TournamentResult } from "../src/championship/tournament";
import { benchmarkConfig, MASTER } from "./benchmark-helpers";
import { elimination, headsUpConfig } from "./heads-up-helpers";
import { sitAndGoConfig } from "./sit-and-go-helpers";
import { ai, human } from "./helpers";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Synthetic immutable results that follow the rules independently of tournamentProgress. */
function rows(m: ExperimentManifest, ends: number[][], edit: (r: TrialResult, hand: number) => void = () => {}): ResultRow[] {
  const match = m.matches![0]!, seats = m.schedule[0]!.seats, agent = (id: string) => m.config.agents.find(a => a.id === id)!;
  let stacks = seats.map(() => m.config.rules.stack), previous: HandPositions | null = null;
  return m.schedule.map((t, hand) => {
    if (hand >= ends.length) return { index: t.index, block: t.block, status: "pending", result: null };
    const alive = stacks.flatMap((n, seat) => n > 0 ? [seat] : []), level = blindLevel(m, hand);
    const p = nextPositions(6, alive, previous, match.initialButton!), end = ends[hand]!;
    const result: TrialResult = { version: 1, status: "complete", handId: t.handId, rated: true, reasons: [], decisions: [], button: p.buttonSeat, smallBlind: level.smallBlind, bigBlind: level.bigBlind,
      positions: { buttonSeat: p.buttonSeat, smallBlindSeat: p.smallBlindSeat, bigBlindSeat: p.bigBlindSeat },
      participants: alive.map(seat => ({ agentId: seats[seat]!, configHash: digest(agent(seats[seat]!)), modelId: agent(seats[seat]!).model.id, seat, sessionId: `${t.tableId}/s${seat}`, net: end[seat]! - stacks[seat]!, startStack: stacks[seat]!, endStack: end[seat]!,
        flags: { seat, vpip: false, pfr: false, sawFlop: false, wentToShowdown: false, wonAtShowdown: false, postflop: { bets: 0, raises: 0, calls: 0, folds: 0, checks: 0 } } as never })) };
    edit(result, hand);
    previous = { ...p, bigBlindSeat: p.bigBlindSeat, dealt: alive.length };
    stacks = [...end];
    return { index: t.index, block: t.block, status: "complete", result };
  });
}
const progress = (m: ExperimentManifest, r: ResultRow[]) => tournamentProgress(m, m.matches![0]!, r);
const done = (m: ExperimentManifest, r: ResultRow[]) => progress(m, r).result! as TournamentResult;
const placeOf = (m: ExperimentManifest, res: TournamentResult, seat: number) => (res.placements ?? res.diagnostic!.placements).find(p => p.agentId === m.schedule[0]!.seats[seat])!;

// Seat stacks per hand (total 120). Hand 3 busts seats 4 (start 20) and 5 (start 10) together.
const unequal = [[40, 0, 20, 20, 20, 20], [40, 0, 50, 0, 20, 10], [40, 0, 80, 0, 0, 0], [0, 0, 120, 0, 0, 0]];
// Two equal 20-chip stacks bust together, then three equal 20-chip stacks.
const equal = [[60, 0, 0, 20, 20, 20], [120, 0, 0, 0, 0, 0]];

describe("six-max sit-and-go configuration, prompt and plan", () => {
  it("accepts exactly one six-entrant 6-max elimination tournament and leaves existing designs unchanged", () => {
    const m = planExperiment(sitAndGoConfig(), MASTER);
    expect(m.design).toBe("six-max-sit-and-go-v1");
    const bad = (c: unknown) => expect(() => ExperimentConfigSchema.parse(c)).toThrow();
    const c = sitAndGoConfig();
    bad({ ...c, agents: c.agents.slice(0, 5) });
    bad({ ...c, championship: { ...c.championship!, bestOf: 3 } });
    bad({ ...c, championship: { ...c.championship!, mode: "cash", levels: [c.championship!.levels[0]] } });
    bad({ ...c, rules: { ...c.rules, variant: "heads-up-nlhe" } });
    bad({ ...c, championship: { ...c.championship!, format: "round-robin" } });
    const prompt = promptSpec(); bad({ ...c, agents: c.agents.map(a => ({ ...a, promptVersion: prompt.version, promptDigest: digest([prompt.system, ACTION_JSON_SCHEMA]) })) });
    expect(planExperiment(benchmarkConfig({ blocks: 2 }), MASTER).design).toBe("reset-stacks-cyclic-six-v1");
    expect(planExperiment(headsUpConfig(elimination("best-of", 3), 2, 2), MASTER).design).toBe("heads-up-championship-v1");
  });
  it("adds six-max-tournament-v1 without changing any existing prompt byte", () => {
    expect(sha(promptSpec().system)).toBe("20b6f1731837fe3917f004a3ca574a879c7065e38e10cd7893660321b4b9c60e");
    expect(sha(promptSpec("heads-up-cash").system)).toBe("06fc8ac64a5a1751686e2f667d963b463e0dfe83658183c57a97d8e6087d26cc");
    expect(sha(promptSpec("heads-up-elimination").system)).toBe("cd1c8373c94d74cc352d65cecef0d51b185e6c788f416bdd06199b1b9d3ba1c4");
    const t = promptSpec("six-max-tournament");
    expect(t.version).toBe("six-max-tournament-v1");
    expect(t.system).toContain("six-handed");expect(t.system).toContain("sit-and-go tournament (no rebuys)");expect(t.system).toContain("permanently eliminated");expect(t.system).not.toContain("cash game");
  });
  it("commits a reproducible seat assignment and initial button, fixed for every hand slot", () => {
    const a = planExperiment(sitAndGoConfig(40), MASTER), b = planExperiment(sitAndGoConfig(40), MASTER), other = planExperiment(sitAndGoConfig(40), "33".repeat(32));
    expect(a).toEqual(b);
    const seats = a.schedule[0]!.seats;
    expect([...seats].sort()).toEqual(a.config.agents.map(x => x.id).sort());
    expect(a.schedule).toHaveLength(40);expect(a.matches).toHaveLength(1);
    expect(a.matches![0]).toMatchObject({ index: 0, agents: seats, trials: a.schedule.map(t => t.index) });
    expect(a.matches![0]!.initialButton).toBeGreaterThanOrEqual(0);expect(a.matches![0]!.initialButton).toBeLessThan(6);
    for (const t of a.schedule) { expect(t.seats).toEqual(seats); expect(t.block).toBe(t.index); expect(seedCommitment(blockSeed(MASTER, t.block, a.id), t.handId)).toBe(t.commitment); }
    // A different private master commits to a different deck schedule (and, almost surely, seating).
    expect(other.schedule[0]!.commitment).not.toBe(a.schedule[0]!.commitment);
    const variety = new Set(Array.from({ length: 12 }, (_, i) => { const p = planExperiment(sitAndGoConfig(40), (i + 40).toString(16).padStart(2, "0").repeat(32)); return `${p.schedule[0]!.seats.join()}|${p.matches![0]!.initialButton}`; }));
    expect(variety.size).toBeGreaterThan(6);
    // The committed seating, button and slots cannot be changed for a running tournament.
    expect(() => { (a.matches![0] as { initialButton?: number }).initialButton = 0; }).toThrow();
    const copy = JSON.parse(canonical(a)) as ExperimentManifest;
    for (const tamper of [(m: ExperimentManifest) => { m.matches![0]!.initialButton = (m.matches![0]!.initialButton! + 1) % 6; }, (m: ExperimentManifest) => { m.schedule[5]!.seats.reverse(); },
      (m: ExperimentManifest) => { m.matches![0]!.agents.reverse(); }, (m: ExperimentManifest) => { m.schedule.pop(); }, (m: ExperimentManifest) => { m.config.championship!.levels[1]!.bigBlind = 6; }]) {
      const t = JSON.parse(canonical(copy)) as ExperimentManifest; tamper(t); expect(() => verifyManifest(t, MASTER)).toThrow();
    }
    expect(verifyManifest(copy, MASTER)).toEqual(a);
    expect(rotationsPerBlock(a)).toBe(1);
    expect(rotationsPerBlock(planExperiment(benchmarkConfig(), MASTER))).toBe(6);
    expect(rotationsPerBlock(planExperiment(headsUpConfig(undefined, 2, 2), MASTER))).toBe(2);
    expect(rotationsPerBlock(planExperiment(headsUpConfig(elimination(), 2, 2), MASTER))).toBe(1);
  });
});

describe("six-max sit-and-go state (pure)", () => {
  const m = planExperiment(sitAndGoConfig(30), MASTER);
  it("progresses blinds by completed hands and carries stacks and rotation into each boundary", () => {
    const r = rows(m, unequal.slice(0, 3)), p = progress(m, r);
    expect(p.next).toBe(3);
    expect(p.boundary).toMatchObject({ stacks: [40, 0, 80, 0, 0, 0], smallBlind: 2, bigBlind: 4 });
    expect(p.boundary!.positions).toEqual(nextPositions(6, [0, 2], { ...r[2]!.result!.positions!, bigBlindSeat: r[2]!.result!.positions!.bigBlindSeat!, dealt: 4 }, m.matches![0]!.initialButton!));
    expect(progress(m, rows(m, [])).boundary).toMatchObject({ stacks: [20, 20, 20, 20, 20, 20], smallBlind: 1, bigBlind: 2 });
    expect(blindLevel(m, 2)).toMatchObject({ bigBlind: 2 });expect(blindLevel(m, 3)).toMatchObject({ bigBlind: 4 });expect(blindLevel(m, 10)).toMatchObject({ bigBlind: 16 });
  });
  it("completes with exactly one champion and ranks a simultaneous bust-out by starting stack", () => {
    const res = done(m, rows(m, unequal));
    expect(res).toMatchObject({ status: "complete", certification: "certified", hands: 4, reasons: [], diagnostic: null });
    expect(res.winner).toBe(m.schedule[0]!.seats[2]);
    expect([0, 1, 2, 3, 4, 5].map(s => placeOf(m, res, s).place)).toEqual([2, 6, 1, 5, 3, 4]);
    expect(res.placements!.every(p => !p.shared)).toBe(true);
    expect(res.eliminations.map(e => [e.hand, e.agents.length])).toEqual([[1, 1], [2, 1], [3, 2], [4, 1]]);
    expect(Object.values(res.stacks).reduce((a, b) => a + b, 0)).toBe(120);
    expect(Object.values(res.net).reduce((a, b) => a + b, 0)).toBe(0);
  });
  it("shares places between equal starting stacks, including a three-way bust-out", () => {
    const res = done(m, rows(m, equal));
    expect(res.certification).toBe("certified");
    expect([0, 1, 2, 3, 4, 5].map(s => placeOf(m, res, s).place)).toEqual([1, 5, 5, 2, 2, 2]);
    expect([1, 2, 3, 4, 5].every(s => placeOf(m, res, s).shared)).toBe(true);
    expect(res.placements!.filter(p => p.place === 1)).toHaveLength(1);
  });
  it("never crowns a chip leader when the hand cap is reached with several survivors", () => {
    const short = planExperiment(sitAndGoConfig(3), MASTER);
    const res = done(short, rows(short, [[21, 19, 20, 20, 20, 20], [22, 18, 20, 20, 20, 20], [30, 10, 20, 20, 20, 20]]));
    expect(res).toMatchObject({ status: "invalid", winner: null, placements: null, diagnostic: null, certification: null, reasons: ["hand-limit-without-elimination"] });
  });
  it("keeps a decision-quality failure as a diagnostic, uncertified outcome with no official standings", () => {
    const res = done(m, rows(m, unequal, (r, h) => { if (h === 1) { r.rated = false; r.reasons = ["timeout", "fallback", "corrected"];
      r.decisions = ["fallback_timeout", "fallback_invalid", "corrected"].map((source, i) => ({ agentId: r.participants[0]!.agentId, configHash: null, category: (["timeout", "fallback", "corrected"] as const)[i]!, source, latencyMs: 0, accountedNano: 0, reportedNano: null, estimatedNano: null })); } }));
    expect(res).toMatchObject({ status: "complete", certification: "uncertified", winner: null, placements: null, uncertifiedTrials: [1] });
    expect(res.diagnostic!.champion).toBe(m.schedule[0]!.seats[2]);
    const outcome = tournamentOutcome(m, [{ index: 0, status: "complete", result: res }]);
    expect(outcome).toMatchObject({ status: "complete", certification: "uncertified", official: false, winner: null, standings: null, rankings: null });
    const certified = tournamentOutcome(m, [{ index: 0, status: "complete", result: done(m, rows(m, unequal)) }]);
    expect(certified).toMatchObject({ official: true, certification: "certified", winner: m.schedule[0]!.seats[2] });expect(certified.standings).toHaveLength(6);
    expect(tournamentOutcome(m, [{ index: 0, status: "running", result: null }])).toMatchObject({ status: "running", official: false, winner: null, standings: null });
  });
  it("invalidates integrity failures, tampering and interruptions without a champion", () => {
    const invalid = (r: ResultRow[], reason: string) => {
      const res = done(m, r);
      expect(res).toMatchObject({ status: "invalid", winner: null, placements: null, diagnostic: null });expect(res.reasons).toContain(reason);
      expect(tournamentOutcome(m, [{ index: 0, status: "invalid", result: res }])).toMatchObject({ official: false, winner: null, standings: null, diagnostic: null });
    };
    invalid(rows(m, unequal, (r, h) => { if (h === 1) { r.rated = false; r.reasons = ["replay-unverified"]; } }), "replay-unverified");
    invalid(rows(m, unequal, (r, h) => { if (h === 1) { r.rated = false; r.reasons = ["timeout", "provider-mismatch"]; } }), "provider-mismatch");
    // A budget refusal or provider error is never the agent's play, even though its category is "fallback".
    for (const source of ["fallback_budget", "fallback_error"]) invalid(rows(m, unequal, (r, h) => { if (h === 1) { r.rated = false; r.reasons = ["fallback"];
      r.decisions = [{ agentId: r.participants[0]!.agentId, configHash: null, category: "fallback", source, latencyMs: 0, accountedNano: 0, reportedNano: null, estimatedNano: null }]; } }), "infrastructure-fallback");
    invalid(rows(m, unequal, (r, h) => { if (h === 2) r.positions!.buttonSeat = (r.positions!.buttonSeat + 2) % 6; }), "blind-schedule-mismatch");
    invalid(rows(m, unequal, (r, h) => { if (h === 3) r.bigBlind = 2; }), "blind-schedule-mismatch");
    invalid(rows(m, unequal, (r, h) => { if (h === 1) r.participants[0]!.startStack = 41; }), "stack-snapshot-mismatch");
    invalid(rows(m, unequal, (r, h) => { if (h === 1) r.participants.push({ ...r.participants[0]!, seat: 1, agentId: m.schedule[0]!.seats[1]!, startStack: 0, endStack: 0, net: 0 }); }), "participant-mismatch");
    invalid(rows(m, [[40, 0, 20, 20, 20, 21], ...unequal.slice(1)]), "chip-conservation");
    const interrupted = rows(m, unequal);
    interrupted[2] = { ...interrupted[2]!, status: "invalid", result: { ...interrupted[2]!.result!, status: "invalid", rated: false, reasons: ["interrupted-trial"], participants: [] } };
    invalid(interrupted, "incomplete-or-interrupted-hand");
    const after = rows(m, unequal); after[4] = { ...after[3]!, index: 4, block: 4 };
    invalid(after, "played-after-elimination");
  });
  it("counts surviving short-handed hands in diagnostics but publishes no strength intervals or rankings", () => {
    const analysis = analyzeResults(m, rows(m, unequal));
    expect(analysis.uncertaintyUnit).toBe("elimination-no-strength-intervals");expect(analysis.rankings).toBeNull();
    expect(analysis.ratedBlocks).toBe(4);expect(analysis.agents.reduce((n, a) => n + a.hands, 0)).toBe(6 + 5 + 4 + 2);
    expect(analysis.agents.every(a => a.bbPer100 === null && a.ci95BbPer100 === null)).toBe(true);
  });
});

describe("TableActor six-seat elimination boundaries", () => {
  const config = { ...DEFAULT_TABLE_CONFIG, tableId: "t", name: "t", smallBlind: 1, bigBlind: 2, buyIn: 20, aiAutoRebuy: false, elimination: true };
  const deps = (initialStacks: number[], initialBlinds: { buttonSeat: number; smallBlindSeat: number; bigBlindSeat: number }) => ({ scheduler: new FakeScheduler(), initialStacks, initialBlinds });
  it("seats only surviving entrants, never refills or reassigns an eliminated seat, and refuses takeovers", () => {
    const actor = new TableActor(config, deps([30, 0, 40, 0, 50, 0], { buttonSeat: 4, smallBlindSeat: 0, bigBlindSeat: 2 }));
    const opened: number[] = [];actor.subscribe({ sessionOpened: s => opened.push(s.seat) });
    for (let seat = 0; seat < 6; seat++) actor.setSeatPolicy(seat, { refill: ai(seat), claimable: true });
    actor.start();
    expect(opened.sort()).toEqual([0, 2, 4]);
    expect(actor.currentHandId).not.toBeNull();
    for (const seat of [0, 1, 2]) expect(actor.requestSeat(seat, human("intruder"))).toMatchObject({ ok: false });
    actor.stop();
  });
  it("rejects inconsistent tournament boundaries and keeps every existing guard", () => {
    const bad = (c: object, d: object) => expect(() => new TableActor({ ...config, ...c } as typeof config, { scheduler: new FakeScheduler(), ...d })).toThrow();
    bad({}, deps([30, 0, 40, 0, 50, 0], { buttonSeat: 4, smallBlindSeat: 2, bigBlindSeat: 0 }));
    bad({}, deps([30, 0, 40, 0, 50, 0], { buttonSeat: 1, smallBlindSeat: 2, bigBlindSeat: 4 }));
    bad({}, deps([60, 0, 0, 0, 60, 0], { buttonSeat: 0, smallBlindSeat: 4, bigBlindSeat: 0 }));
    bad({}, deps([120, 0, 0, 0, 0, 0], { buttonSeat: 0, smallBlindSeat: 0, bigBlindSeat: 0 }));
    bad({}, deps([30, -1, 40, 0, 50, 1], { buttonSeat: 4, smallBlindSeat: 5, bigBlindSeat: 0 }));
    bad({}, { initialStacks: [20, 20, 20, 20, 20, 20] });
    bad({ elimination: false }, deps([30, 0, 40, 0, 50, 0], { buttonSeat: 4, smallBlindSeat: 0, bigBlindSeat: 2 }));
    bad({ aiAutoRebuy: true }, {});
    bad({ maxSeats: 3 }, {});
    bad({ maxSeats: 2 }, { initialStacks: [20, 0] });
    // Heads-up inside a six-seat table: the button posts the small blind.
    expect(() => new TableActor(config, deps([60, 0, 0, 0, 60, 0], { buttonSeat: 4, smallBlindSeat: 4, bigBlindSeat: 0 }))).not.toThrow();
  });
});
