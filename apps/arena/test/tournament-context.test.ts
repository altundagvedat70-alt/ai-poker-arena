import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ACTION_JSON_SCHEMA, ExperimentConfigSchema, buildMessages, promptSpec, type AgentDecision } from "@arena/ai";
import { projectForAgent } from "@arena/projector";
import { AgentViewSchema, type AgentView, type TournamentHandContext } from "@arena/protocol";
import { TableActor } from "../src/table/TableActor";
import { FakeScheduler } from "../src/table/scheduler";
import { DEFAULT_TABLE_CONFIG } from "../src/table/types";
import { AgentManager, type DecisionMaker } from "../src/agents/AgentManager";
import { digest, planExperiment, type ExperimentManifest } from "../src/benchmark/plan";
import type { ResultRow } from "../src/benchmark/statistics";
import { attachTournamentContext, buildHandContext, CONTEXT_PROMPT_VERSION, tournamentContextEnabled } from "../src/championship/context";
import { tournamentProgress, type TournamentResult } from "../src/championship/tournament";
import { MASTER } from "./benchmark-helpers";
import { headsUpConfig, elimination } from "./heads-up-helpers";
import { contextConfig, sitAndGoConfig, syntheticRows } from "./sit-and-go-helpers";
import { agentIdentity } from "@arena/ai";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const m = planExperiment(contextConfig(30), MASTER), v1 = planExperiment(sitAndGoConfig(30), MASTER);
const progress = (x: ExperimentManifest, r: ResultRow[]) => tournamentProgress(x, x.matches![0]!, r);
const contextAt = (ends: number[][]) => progress(m, syntheticRows(m, ends)).boundary!.context!;
// Seat stacks after each hand (total 120): seat 1 busts; seat 3 busts; seats 4 (20) and 5 (10) bust together.
const unequal = [[40, 0, 20, 20, 20, 20], [40, 0, 50, 0, 20, 10], [40, 0, 80, 0, 0, 0], [0, 0, 120, 0, 0, 0]];

/** A six-seat single-hand table at a tournament boundary, built exactly as runTrial builds one. */
function boundaryTable(context: TournamentHandContext, stacks: number[], seed = "ab".repeat(32)) {
  const alive = stacks.flatMap((n, s) => n > 0 ? [s] : []);
  const button = context.standings.length ? alive[(context.handNumber - 1) % alive.length]! : 0;
  const after = (s: number) => alive.find(x => x > s) ?? alive[0]!, sb = alive.length === 2 ? button : after(button);
  const actor = new TableActor({ ...DEFAULT_TABLE_CONFIG, maxSeats: 6, tableId: "t", name: "t", smallBlind: context.level.smallBlind, bigBlind: context.level.bigBlind, buyIn: 20, aiAutoRebuy: false, elimination: true, holeCamAllowed: false },
    { scheduler: new FakeScheduler(), seeds: () => seed, initialStacks: stacks, initialBlinds: { buttonSeat: button, smallBlindSeat: sb, bigBlindSeat: after(sb) } });
  alive.forEach(s => actor.setSeatPolicy(s, { refill: { kind: "ai", agentId: `agent-${s}`, modelId: `vendor/model-${s}`, label: "Private benchmark agent" }, claimable: false }));
  return actor;
}
/** Play a hand turn by turn (call or check), snapshotting every decision exactly as AgentManager does. */
function playSnapshots(actor: TableActor, context: TournamentHandContext): AgentView[] {
  const views: AgentView[] = [];
  actor.start();
  for (let i = 0; i < 60 && actor.openTurn; i++) {
    const turn = actor.openTurn, view = attachTournamentContext(projectForAgent(actor.projectionSource(), turn.seat), context);
    views.push(view);
    // One minimum raise, then check or call, so the hand reaches later streets with chips committed.
    const legal = view.legal, intent = i === 0 && legal.raise ? { kind: "raise" as const, amount: legal.raise.min } : legal.canCheck ? { kind: "check" as const } : { kind: "call" as const };
    expect(actor.submitAction(turn.seat, intent, { source: "model", turnId: turn.turnId })).toMatchObject({ ok: true });
  }
  actor.stop();
  return views;
}

describe("tournament hand context (pure, from immutable results)", () => {
  it("numbers hands from the verified prefix and tracks entrants, eliminations, phase and standings", () => {
    const c0 = contextAt([]);
    expect(c0).toMatchObject({ schema: "tournament-context-v1", format: "sit-and-go", handNumber: 1, totalEntrants: 6, remaining: 6, eliminated: 0, phase: "six-handed", headsUp: false, eliminations: [] });
    expect(c0.standings.map(s => [s.seat, s.stack, s.chipRank])).toEqual([0, 1, 2, 3, 4, 5].map(s => [s, 20, 1]));
    const c1 = contextAt(unequal.slice(0, 1));
    expect(c1).toMatchObject({ handNumber: 2, remaining: 5, eliminated: 1, phase: "five-handed", eliminations: [{ hand: 1, seat: 1, place: 6, shared: false }] });
    expect(c1.standings.map(s => [s.seat, s.chipRank])).toEqual([[0, 1], [2, 2], [3, 2], [4, 2], [5, 2]]);
    const c2 = contextAt(unequal.slice(0, 2));
    expect(c2).toMatchObject({ handNumber: 3, remaining: 4, phase: "four-handed" });
    expect(c2.standings.map(s => [s.seat, s.stack, s.chipRank])).toEqual([[2, 50, 1], [0, 40, 2], [4, 20, 3], [5, 10, 4]]);
    // Same-hand bust-out (20 and 10 chips) and the three-to-two transition in one step.
    const c3 = contextAt(unequal.slice(0, 3));
    expect(c3).toMatchObject({ handNumber: 4, remaining: 2, eliminated: 4, phase: "heads-up", headsUp: true });
    expect(c3.eliminations).toEqual([{ hand: 1, seat: 1, place: 6, shared: false }, { hand: 2, seat: 3, place: 5, shared: false }, { hand: 3, seat: 4, place: 3, shared: false }, { hand: 3, seat: 5, place: 4, shared: false }]);
    // Equal stacks share a place in the elimination history and a rank in the standings.
    const shared = contextAt([[60, 0, 0, 20, 20, 20]]);
    expect(shared.eliminations).toEqual([{ hand: 1, seat: 1, place: 5, shared: true }, { hand: 1, seat: 2, place: 5, shared: true }]);
    expect(shared.standings.map(s => s.chipRank)).toEqual([1, 2, 2, 2]);
    // The authoritative number is the slot the director plays next.
    for (let n = 0; n < 4; n++) expect(progress(m, syntheticRows(m, unequal.slice(0, n))).next).toBe(contextAt(unequal.slice(0, n)).handNumber - 1);
  });
  it("reports the current level, the next level and the hands until it at every level edge", () => {
    // Levels start after 0, 3, 6, 10 and 20 completed hands.
    const at = (completed: number) => buildHandContext(m, m.schedule[0]!.seats, Object.fromEntries(m.schedule[0]!.seats.map(id => [id, 20])), completed, []);
    expect(at(0)).toMatchObject({ handNumber: 1, level: { number: 1, smallBlind: 1, bigBlind: 2, ante: 0 }, nextLevel: { number: 2, smallBlind: 2, bigBlind: 4, startsAtHand: 4, handsUntil: 3 } });
    expect(at(2)).toMatchObject({ handNumber: 3, level: { number: 1 }, nextLevel: { number: 2, startsAtHand: 4, handsUntil: 1 } });
    expect(at(3)).toMatchObject({ handNumber: 4, level: { number: 2, bigBlind: 4 }, nextLevel: { number: 3, startsAtHand: 7, handsUntil: 3 } });
    expect(at(9)).toMatchObject({ handNumber: 10, level: { number: 3, bigBlind: 8 }, nextLevel: { number: 4, startsAtHand: 11, handsUntil: 1 } });
    expect(at(19)).toMatchObject({ level: { number: 4, bigBlind: 16 }, nextLevel: { number: 5, bigBlind: 120, startsAtHand: 21, handsUntil: 1 } });
    expect(at(20)).toMatchObject({ handNumber: 21, level: { number: 5, smallBlind: 60, bigBlind: 120 }, nextLevel: null });
    for (let n = 0; n < 25; n++) { const c = at(n); if (c.nextLevel) expect(c.nextLevel.startsAtHand - c.handNumber).toBe(c.nextLevel.handsUntil); }
  });
  it("records a context digest per hand for v2 only, and invalidates a missing, altered or unexpected one", () => {
    const res = progress(m, syntheticRows(m, unequal)).result! as TournamentResult;
    expect(res).toMatchObject({ status: "complete", certification: "certified" });
    expect(syntheticRows(m, unequal).slice(0, 4).every(r => r.result!.context?.schema === "tournament-context-v1")).toBe(true);
    for (const edit of [(r: NonNullable<ResultRow["result"]>) => { r.context = { ...r.context!, digest: "0".repeat(64) }; }, (r: NonNullable<ResultRow["result"]>) => { delete r.context; }]) {
      const bad = progress(m, syntheticRows(m, unequal, (r, h) => { if (h === 2) edit(r); })).result! as TournamentResult;
      expect(bad).toMatchObject({ status: "invalid", winner: null, reasons: ["context-mismatch"] });
    }
    // v1 tournaments never carry or require a context.
    expect(progress(v1, syntheticRows(v1, [])).boundary!.context).toBeUndefined();
    expect(syntheticRows(v1, unequal).every(r => !r.result?.context)).toBe(true);
    expect(progress(v1, syntheticRows(v1, unequal)).result).toMatchObject({ status: "complete", certification: "certified" });
    const injected = progress(v1, syntheticRows(v1, unequal, (r, h) => { if (h === 1) r.context = { schema: "tournament-context-v1", digest: "1".repeat(64) }; })).result!;
    expect(injected).toMatchObject({ status: "invalid", reasons: ["context-mismatch"] });
  });
});

describe("per-decision tournament snapshots", () => {
  it("keeps hand-start, current and committed chips consistent with the view at every decision of a hand", () => {
    const context = contextAt(unequal.slice(0, 1)), stacks = [40, 0, 20, 20, 20, 20];
    const views = playSnapshots(boundaryTable(context, stacks), context);
    expect(views.length).toBeGreaterThan(5);
    expect(new Set(views.map(v => v.street)).size).toBeGreaterThan(1);
    for (const v of views) {
      const t = v.tournament!, d = t.decision;
      expect(v.handNo).toBe(t.hand.handNumber);expect(v.handNo).toBe(2);
      expect(d.you.handStartStack).toBe(stacks[v.you.seat]);
      expect(d.you.committed).toBe(stacks[v.you.seat]! - v.you.stack);expect(d.you.committed).toBeGreaterThanOrEqual(v.you.streetBet);
      expect(d.you.stackBb).toBe(Math.round(v.you.stack * 100 / v.bigBlind) / 100);expect(d.you.handStartBb).toBe(stacks[v.you.seat]! / 2);
      expect(d.opponents.map(o => o.seat)).toEqual(v.seats.map(s => s.seat));
      for (const o of d.opponents) { const s = v.seats.find(x => x.seat === o.seat)!; expect(o.committed).toBe(o.handStartStack - s.stack);expect(o.committed).toBeGreaterThanOrEqual(s.streetBet); }
      const committed = d.you.committed + d.opponents.reduce((n, o) => n + o.committed, 0);
      expect(committed).toBe(v.pots.reduce((n, p) => n + p.amount, 0) + v.you.streetBet + v.seats.reduce((n, s) => n + s.streetBet, 0));
      expect(d.remainingOpponents).toBe(4);expect(v.seats).toHaveLength(4);
      expect(AgentViewSchema.parse(v)).toEqual(v);
    }
  });
  it("gives every agent in a hand the same public context and only its own cards", () => {
    const context = contextAt(unequal.slice(0, 2)), views = playSnapshots(boundaryTable(context, [40, 0, 50, 0, 20, 10]), context);
    const bySeat = new Map(views.map(v => [v.you.seat, v]));
    expect(bySeat.size).toBe(4);
    expect(new Set(views.map(v => digest(v.tournament!.hand))).size).toBe(1);
    expect(views.every(v => v.tournament!.hand === context || digest(v.tournament!.hand) === digest(context))).toBe(true);
    for (const v of bySeat.values()) for (const o of bySeat.values()) if (o.you.seat !== v.you.seat) for (const card of o.you.holeCards) expect(JSON.stringify(v)).not.toContain(`"${card}"`);
  });
  it("is frozen: neither the prompt builder nor an agent can change a snapshot", () => {
    const context = contextAt([]), [view] = playSnapshots(boundaryTable(context, [20, 20, 20, 20, 20, 20]), context);
    expect(Object.isFrozen(view)).toBe(true);expect(Object.isFrozen(view!.tournament!.hand.standings[0])).toBe(true);
    expect(() => { (view as { handNo: number }).handNo = 99; }).toThrow();
    expect(() => { (view!.tournament!.decision.you as { committed: number }).committed = 0; }).toThrow();
    expect(() => { (view!.tournament!.hand.standings as unknown[]).push({}); }).toThrow();
    const before = JSON.stringify(view);buildMessages(view!, "six-max-tournament-context");expect(JSON.stringify(view)).toBe(before);
  });
  it("fails closed on any disagreement and rejects fields outside the schema", () => {
    const context = contextAt(unequal.slice(0, 1)), actor = boundaryTable(context, [40, 0, 20, 20, 20, 20]);actor.start();
    const base = projectForAgent(actor.projectionSource(), actor.openTurn!.seat);actor.stop();
    expect(() => attachTournamentContext(base, contextAt([]))).toThrow(/remaining entrants/);
    expect(() => attachTournamentContext({ ...base, bigBlind: 4 }, context)).toThrow(/blinds/);
    expect(() => attachTournamentContext({ ...base, you: { ...base.you, stack: base.you.stack + 1 } }, context)).toThrow(/Committed/);
    expect(() => attachTournamentContext(attachTournamentContext(base, context), context)).toThrow(/already/);
    const ok = attachTournamentContext(base, context);
    expect(() => AgentViewSchema.parse({ ...ok, tournament: { ...ok.tournament!, hand: { ...ok.tournament!.hand, seed: "x" } } })).toThrow();
    expect(() => AgentViewSchema.parse({ ...ok, tournament: { ...ok.tournament!, decision: { ...ok.tournament!.decision, opponents: [{ ...ok.tournament!.decision.opponents[0]!, modelId: "vendor/model" }] } } })).toThrow();
  });
  it("serves an algorithmic DecisionMaker the same typed snapshot, and dispatches nothing when a snapshot fails", async () => {
    const context = contextAt([]), scheduler = new FakeScheduler(), seen: AgentView[] = [];
    const actor = boundaryTable(context, [20, 20, 20, 20, 20, 20]);
    // A non-LLM decision maker: no prompt, no provider. It reads only the typed view.
    const algorithmic: DecisionMaker = { decide: async view => { seen.push(view); const intent = view.legal.canCheck ? { kind: "check" as const } : { kind: "fold" as const };
      return { intent, source: "model", fatal: false, record: {} as AgentDecision["record"] }; } };
    const manager = new AgentManager({ actor, scheduler, agentFor: () => algorithmic, minThinkDisplayMs: 0, prepareView: v => attachTournamentContext(v, context) });
    manager.start();actor.start();
    for (let i = 0; i < 20 && actor.openTurn; i++) { await manager.idle(); await Promise.resolve(); }
    manager.stop();actor.stop();
    expect(seen.length).toBeGreaterThan(0);
    for (const v of seen) { expect(Object.isFrozen(v)).toBe(true);expect(v.tournament!.hand).toEqual(context);expect(v.handNo).toBe(1); }
    let failures = 0, decided = 0;
    const broken = boundaryTable(context, [20, 20, 20, 20, 20, 20]), m2 = new AgentManager({ actor: broken, scheduler, agentFor: () => ({ decide: async () => { decided++; throw new Error("unreachable"); } }), minThinkDisplayMs: 0,
      prepareView: () => { throw new Error("inconsistent snapshot"); }, onViewFailure: () => failures++ });
    m2.start();broken.start();await m2.idle();m2.stop();broken.stop();
    expect(failures).toBe(1);expect(decided).toBe(0);
  });
});

describe("context-aware prompt and configuration", () => {
  it("leaves every earlier prompt byte-for-byte unchanged and versions the new one", () => {
    expect(sha(promptSpec().system)).toBe("20b6f1731837fe3917f004a3ca574a879c7065e38e10cd7893660321b4b9c60e");
    expect(sha(promptSpec("heads-up-cash").system)).toBe("06fc8ac64a5a1751686e2f667d963b463e0dfe83658183c57a97d8e6087d26cc");
    expect(sha(promptSpec("heads-up-elimination").system)).toBe("cd1c8373c94d74cc352d65cecef0d51b185e6c788f416bdd06199b1b9d3ba1c4");
    expect(sha(promptSpec("six-max-tournament").system)).toBe("f216f08a28ae290a4e00e5e9d057dfcabfba944c703f6e9fa5e75b1adb0e6e81");
    const v2 = promptSpec("six-max-tournament-context");
    expect(v2.version).toBe(CONTEXT_PROMPT_VERSION);expect(v2.system.startsWith(promptSpec("six-max-tournament").system)).toBe(true);
  });
  it("renders every context field from the snapshot and nothing private", () => {
    const context = contextAt(unequal.slice(0, 2)), views = playSnapshots(boundaryTable(context, [40, 0, 50, 0, 20, 10]), context), view = views[0]!;
    const text = buildMessages(view, "six-max-tournament-context")[1]!.content, lines = text.split("\n");
    expect(lines[0]).toMatch(/^HAND #3 /);
    expect(lines[1]).toBe("TOURNAMENT: sit-and-go hand #3 | 6 entrants | 4 remaining | 2 eliminated | four-handed");
    expect(lines[2]).toBe("Level 1: blinds 1/2, no ante | Next: level 2 blinds 2/4 from hand #4 (1 more hand at this level after this one)");
    expect(lines[3]).toContain("#1 Seat 2");expect(lines[3]).toContain("50 (25 bb)");expect(lines[3]).toContain("#4 Seat 5");
    expect(lines[4]).toBe("Eliminated: Seat 1 in hand 1 (6th) | Seat 3 in hand 2 (5th)");
    expect(lines[5]).toContain(`chip rank ${view.tournament!.decision.you.chipRank} of 4, 3 opponents`);
    expect(lines[6]).toMatch(/^Opponents' chips this hand: Seat \d started/);
    // The v1 message follows unchanged (apart from the hand number now being the tournament's).
    expect(lines.slice(7).join("\n")).toBe(buildMessages(view, "six-max-tournament")[1]!.content.split("\n").slice(1).join("\n"));
    for (const secret of ["agent-", "vendor/", "model-", "seed", "commitment", "exp-", MASTER]) expect(text).not.toContain(secret);
    // A v2 prompt never silently falls back to v1 without context.
    expect(() => buildMessages({ ...view, tournament: undefined }, "six-max-tournament-context")).toThrow(/needs tournament context/);
  });
  it("accepts v1 or v2 sit-and-go configurations, rejects mixed versions and v2 elsewhere, and keeps them distinguishable", () => {
    expect(tournamentContextEnabled(m)).toBe(true);expect(tournamentContextEnabled(v1)).toBe(false);
    expect(m.id).not.toBe(v1.id);expect(m.design).toBe(v1.design);
    // The prompt version is part of the experiment identity, so seating, decks and hand IDs are committed separately.
    expect(m.config.agents.every(a => agentIdentity(a).decisionVersion === "six-max-tournament-v2")).toBe(true);expect(v1.config.agents.every(a => agentIdentity(a).decisionVersion === "six-max-tournament-v1")).toBe(true);
    expect(m.schedule.every(t => t.handId.startsWith(m.id))).toBe(true);expect(m.schedule[0]!.commitment).not.toBe(v1.schedule[0]!.commitment);
    const c = contextConfig(), p1 = promptSpec("six-max-tournament");
    const mixed = { ...c, agents: c.agents.map((a, i) => i === 3 ? { ...a, promptVersion: p1.version, promptDigest: digest([p1.system, ACTION_JSON_SCHEMA]) } : a) };
    expect(() => ExperimentConfigSchema.parse(mixed)).toThrow(/different prompts/);
    const hu = headsUpConfig(elimination(), 2, 4), p2 = promptSpec("six-max-tournament-context");
    expect(() => ExperimentConfigSchema.parse({ ...hu, agents: hu.agents.map(a => ({ ...a, promptVersion: p2.version, promptDigest: digest([p2.system, ACTION_JSON_SCHEMA]) })) })).toThrow();
    expect(() => ExperimentConfigSchema.parse(sitAndGoConfig())).not.toThrow();
  });
});
