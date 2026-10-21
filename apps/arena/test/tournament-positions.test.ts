import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EngineTable, type BlindPlan, type EmittedEvent } from "@arena/engine-adapter";
import type { ActionIntent, HandEvent } from "@arena/protocol";
import { nextPositions, type HandPositions } from "../src/championship/positions";

const MAX = 6;
const hex = (s: string) => createHash("sha256").update(s).digest("hex");
/** Decisions depend only on (tournament, hand, action number) and the legal set, never on the table instance. */
function rng(key: string): () => number {
  let n = 0;
  return () => Number.parseInt(hex(`${key}/${n++}`).slice(0, 8), 16) / 2 ** 32;
}
function decide(table: EngineTable, r: () => number, allInRate: number): ActionIntent {
  const legal = table.legalActions()!;
  if (EngineTable.isNoDecision(legal)) return { kind: "check" };
  const x = r();
  if (x < allInRate && (legal.raise || legal.bet || legal.call?.allIn)) return { kind: "all_in" };
  if (x < allInRate + 0.15 && legal.canFold) return { kind: "fold" };
  if (x < allInRate + 0.25 && legal.raise) return { kind: "raise", amount: legal.raise.min };
  if (x < allInRate + 0.25 && legal.bet) return { kind: "bet", amount: legal.bet.min };
  return legal.canCheck ? { kind: "check" } : { kind: "call" };
}
interface Played { start: Extract<HandEvent, { type: "HandStarted" }>; events: unknown[]; end: number[] }
function play(table: EngineTable, handId: string, seed: string, options: { blinds?: BlindPlan }, r: () => number, allInRate: number): Played {
  const all: EmittedEvent[] = table.startHand(handId, seed, 0, options);
  while (table.handInProgress) {
    const seat = table.legalActions()!.seat;
    all.push(...table.act(seat, decide(table, r, allInRate), "model", 0));
  }
  const start = all.find(e => e.event.type === "HandStarted")!.event as Played["start"];
  const end = Array.from({ length: MAX }, (_, s) => table.view().seats.find(v => v.seat === s)?.stack ?? 0);
  // handNo counts hands at one table instance: a fresh table always starts at 1.
  return { start, end, events: all.map(e => e.event.type === "HandStarted" ? { ...e, event: { ...e.event, handNo: 0 } } : e) };
}

describe("six-max tournament positions match a continuous engine table", () => {
  it("reproduces every hand of thousands of seeded tournaments, including bust-outs and the 3→2 transition", () => {
    const coverage = { tournaments: 0, hands: 0, multiBust: 0, threeBust: 0, toHeadsUpBbAlive: 0, toHeadsUpBbBusted: 0, toHeadsUpFallbackPastSb: 0, bbBustedThreePlus: 0, headsUpHands: 0 };
    for (let t = 0; t < 1500; t++) {
      const allInRate = t % 2 ? 0.4 : 0.06;
      const stack = t % 3 === 0 ? 1000 : 0, stacks = Array.from({ length: MAX }, (_, s) => stack || 200 + Number.parseInt(hex(`stack/${t}/${s}`).slice(0, 4), 16) % 1800);
      const sb = 10 + (t % 4) * 5, bb = sb * 2, initialButton = t % MAX;
      const continuous = new EngineTable({ smallBlind: sb, bigBlind: bb, maxSeats: MAX });
      stacks.forEach((n, s) => continuous.sit(s, `p${s}`, n, 0));
      let carried = [...stacks], previous: HandPositions | null = null;
      for (let h = 0; h < 400; h++) {
        const alive = carried.flatMap((n, s) => n > 0 ? [s] : []);
        if (alive.length < 2) break;
        const handId = `t${t}/h${h}`, seed = hex(`seed/${handId}`);
        const plan = nextPositions(MAX, alive, previous, initialButton);
        // The continuous table is forced only on its first hand (the seed-committed button); afterwards it rotates itself.
        const first = h === 0 ? (alive.length >= 3 ? { buttonSeat: initialButton, smallBlindSeat: alive.find(s => s > initialButton) ?? alive[0]!, bigBlindSeat: 0 } : null) : null;
        if (first) first.bigBlindSeat = alive.find(s => s > first.smallBlindSeat!) ?? alive[0]!;
        const a = play(continuous, handId, seed, first ? { blinds: first } : {}, rng(handId), allInRate);
        const fresh = new EngineTable({ smallBlind: sb, bigBlind: bb, maxSeats: MAX });
        alive.forEach(s => fresh.sit(s, `p${s}`, carried[s]!, 0));
        const b = play(fresh, handId, seed, { blinds: plan }, rng(handId), allInRate);
        expect({ t, h, button: a.start.buttonSeat, sb: a.start.smallBlindSeat, bb: a.start.bigBlindSeat }).toEqual({ t, h, button: plan.buttonSeat, sb: plan.smallBlindSeat, bb: plan.bigBlindSeat });
        expect(b.events).toEqual(a.events);
        expect(b.end).toEqual(a.end);
        expect(a.end.reduce((x, y) => x + y, 0)).toBe(stacks.reduce((x, y) => x + y, 0));

        const busted = alive.filter(s => a.end[s] === 0), survivors = alive.length - busted.length;
        if (busted.length >= 2) coverage.multiBust++;
        if (busted.length >= 3) coverage.threeBust++;
        if (alive.length === 2) coverage.headsUpHands++;
        if (previous && previous.dealt >= 3 && alive.length >= 3 && !alive.includes(previous.bigBlindSeat)) coverage.bbBustedThreePlus++;
        if (previous && previous.dealt >= 3 && alive.length === 2) {
          if (alive.includes(previous.bigBlindSeat)) coverage.toHeadsUpBbAlive++;
          else if (alive.includes(previous.smallBlindSeat!)) coverage.toHeadsUpBbBusted++;
          else coverage.toHeadsUpFallbackPastSb++;
        }
        previous = { buttonSeat: a.start.buttonSeat, smallBlindSeat: a.start.smallBlindSeat, bigBlindSeat: a.start.bigBlindSeat!, dealt: a.start.seats.length };
        carried = a.end;
        // A continuous tournament table stands busted entrants at the boundary (TableActor never refills them).
        for (const s of busted) continuous.stand(`p${s}`, 0);
        coverage.hands++;
        if (survivors === 1) break;
      }
      expect(carried.filter(n => n > 0)).toHaveLength(1);
      coverage.tournaments++;
    }
    console.info("tournament position differential", coverage);
    expect(coverage.hands).toBeGreaterThan(10_000);
    for (const [k, v] of Object.entries(coverage)) expect(v, k).toBeGreaterThan(0);
  }, 120_000);
});
