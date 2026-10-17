import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { ActionIntent } from "@arena/protocol";
import { EngineTable, IllegalIntentError } from "../src";
import { Scenario } from "./harness";

/*
 * M1 hardening: blind rotation rules R1-R5 (GAME-STATE-DESIGN.md §3),
 * all-in blinds, rebuys, settlement (G5) and illegal-action immutability.
 */

function blindsOf(g: Scenario) {
  const s = g.last("HandStarted");
  return { button: s.buttonSeat, sb: s.smallBlindSeat, bb: s.bigBlindSeat };
}

describe("blind rotation: six-max", () => {
  it("moves button, small and big blind one seat per hand around a full table (R1-R4)", () => {
    const g = new Scenario([100_000, 100_000, 100_000, 100_000, 100_000, 100_000]);
    const seen: { button: number; sb: number | null; bb: number | null }[] = [];
    for (let i = 0; i < 12; i++) {
      g.deal();
      seen.push(blindsOf(g));
      g.checkDown();
    }
    seen.forEach((b, i) => {
      expect(b).toEqual({ button: i % 6, sb: (i + 1) % 6, bb: (i + 2) % 6 });
    });
  });
});

describe("blind rotation: heads-up (R5)", () => {
  it("going from three players to two: the previous big blind takes the button", () => {
    const g = new Scenario([1000, 1000, 1000]); // button 0, SB 1, BB 2
    g.deal();
    g.checkDown();
    g.table.stand("p0", g.tick());
    g.deal();
    expect(blindsOf(g)).toEqual({ button: 2, sb: 2, bb: 1 });
    g.checkDown();
    g.deal();
    expect(blindsOf(g)).toEqual({ button: 1, sb: 1, bb: 2 });
  });

  it("going from three to two when the previous big blind leaves", () => {
    const g = new Scenario([1000, 1000, 1000]);
    g.deal(); // button 0, SB 1, BB 2
    g.checkDown();
    g.table.stand("p2", g.tick());
    g.deal();
    const b = blindsOf(g);
    expect(b.sb).toBe(b.button);
    expect(new Set([b.button, b.bb])).toEqual(new Set([0, 1]));
  });

  it("going from two players to three: the big blind still advances one player", () => {
    const g = new Scenario([1000, null, null, 1000]);
    g.deal();
    const hu = blindsOf(g);
    g.checkDown();
    g.table.sit(5, "p5", 1000, g.tick());
    g.deal();
    const three = blindsOf(g);
    const eligible = [0, 3, 5];
    const next = eligible.find((s) => s > hu.bb!) ?? eligible[0];
    expect(three.bb).toBe(next);
    expect(three.sb).not.toBeNull();
  });

  it("nobody posts the big blind in two consecutive hands through joins, leaves, busts and rebuys", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 99 }), { minLength: 30, maxLength: 60 }), (script) => {
        const g = new Scenario([1000, 1000, null, 1000, null, null]);
        let lastBB: string | null = null;
        for (const op of script) {
          // Membership change between hands.
          const seat = op % 6;
          const p = g.table.playerForTests(seat);
          if (op < 25 && !p) g.table.sit(seat, `n${op}-${g.tick()}`, 500 + op * 20, g.tick());
          else if (op < 40 && p && g.table.rawStateForTests.players.filter(Boolean).length > 2) g.table.stand(p.id, g.tick());
          else if (op < 50 && p && p.stack === 0) g.table.rebuy(p.id, 1000, g.tick());
          for (const q of g.table.rawStateForTests.players) if (q && q.stack === 0 && op % 2 === 0) g.table.stand(q.id, g.tick());
          if (!g.table.canStartHand()) continue;

          g.deal();
          const b = blindsOf(g);
          const bbPlayer = g.table.playerForTests(b.bb!)!.id;
          const dealt = g.last("HandStarted").seats.length;
          if (dealt >= 3) {
            expect(b.sb).not.toBeNull();
            expect(bbPlayer).not.toBe(lastBB);
          } else {
            expect(b.sb).toBe(b.button);
            expect(bbPlayer).not.toBe(lastBB);
          }
          lastBB = bbPlayer;
          // Play aggressively so players bust.
          for (let i = 0; i < 100 && g.table.handInProgress; i++) {
            const legal = g.table.legalActions()!;
            const intent: ActionIntent =
              op % 3 === 0 && (legal.raise || legal.bet) ? { kind: "all_in" } : legal.canCheck ? { kind: "check" } : { kind: "call" };
            g.act(legal.seat, intent);
          }
        }
      }),
      { numRuns: 300 },
    );
  });
});

describe("blind rotation: joins and leaves between hands", () => {
  it("a player joining right after the last big blind posts the big blind next hand", () => {
    const g = new Scenario([1000, 1000, 1000, null, 1000]); // button 0, SB 1, BB 2
    g.deal();
    g.checkDown();
    g.table.sit(3, "p3", 1000, g.tick());
    g.deal();
    expect(blindsOf(g)).toEqual({ button: 1, sb: 2, bb: 3 });
  });

  it("a player joining between the button and the small blind gets the button first (documented R3 consequence)", () => {
    const g = new Scenario([1000, null, 1000, null, 1000, null]); // button 0, SB 2, BB 4
    g.deal();
    g.checkDown();
    g.table.sit(1, "p1", 1000, g.tick());
    g.deal(); // BB → 0, SB → 4, button → 2
    expect(blindsOf(g)).toEqual({ button: 2, sb: 4, bb: 0 });
    g.checkDown();
    g.deal(); // BB → 1 (the newcomer), SB → 0, button → 4
    expect(blindsOf(g)).toEqual({ button: 4, sb: 0, bb: 1 });
  });

  it("when the last big blind leaves, the small blind is posted by the same player again (documented R2 consequence)", () => {
    const g = new Scenario([1000, 1000, 1000, 1000]); // button 0, SB 1, BB 2
    g.deal();
    g.checkDown();
    g.table.stand("p2", g.tick());
    g.deal();
    expect(blindsOf(g)).toEqual({ button: 0, sb: 1, bb: 3 });
  });

  it("when the last small blind leaves, the button stays with the same player (documented R3 consequence)", () => {
    const g = new Scenario([1000, 1000, 1000, 1000]); // button 0, SB 1, BB 2
    g.deal();
    g.checkDown();
    g.table.stand("p1", g.tick());
    g.deal();
    expect(blindsOf(g)).toEqual({ button: 0, sb: 2, bb: 3 });
  });
});

describe("rebuys (G3)", () => {
  it("a busted heads-up player rebuys between hands and the next hand deals", () => {
    const g = new Scenario([1000, null, null, 1000]);
    g.deal({ 0: ["As", "Ad"], 3: ["7c", "2d"] }, ["Ac", "Ah", "Kd", "Qs", "3c"]);
    const legal = g.table.legalActions()!;
    g.act(legal.seat, { kind: "all_in" });
    g.act(g.table.legalActions()!.seat, { kind: "call" });
    expect(g.stack(3)).toBe(0);
    expect(g.table.canStartHand()).toBe(false);
    g.table.rebuy("p3", 1000, g.tick());
    expect(g.table.canStartHand()).toBe(true);
    g.deal();
    expect(g.last("HandStarted").seats.map((s) => s.seat)).toEqual([0, 3]);
  });

  it("rebuy is refused mid-hand and keeps the player's seat and rotation", () => {
    const g = new Scenario([1000, 1000, 1000]);
    g.deal();
    expect(() => g.table.rebuy("p1", 100, g.tick())).toThrow(/between hands/);
    g.checkDown();
    g.table.rebuy("p1", 100, g.tick());
    g.deal();
    expect(blindsOf(g)).toEqual({ button: 1, sb: 2, bb: 0 });
  });
});

describe("all-in blinds", () => {
  it("a small blind shorter than the small blind posts what it has, all-in", () => {
    const g = new Scenario([1000, 30, 1000]); // SB seat 1 has 30
    g.deal();
    expect(g.last("BlindsPosted").posts).toContainEqual({ seat: 1, blind: "small", amount: 30 });
    // The all-in small blind is never asked to act.
    g.act(0, { kind: "call" });
    expect(g.table.legalActions()!.seat).toBe(2);
  });

  it("both heads-up blinds all-in from posting runs the board out at the deal", () => {
    const g = new Scenario([40, null, null, 80]);
    const events = g.deal().map((e) => e.event);
    expect(events.map((e) => e.type)).toContain("HandEnded");
    expect(events.filter((e) => e.type === "StreetDealt")).toHaveLength(3);
    expect(g.last("HandStarted").seats).toEqual([
      { seat: 0, stack: 40 },
      { seat: 3, stack: 80 },
    ]);
    expect(g.last("BlindsPosted").posts).toEqual([
      { seat: 0, blind: "small", amount: 40 },
      { seat: 3, blind: "big", amount: 80 },
    ]);
    const ended = g.last("HandEnded");
    expect(ended.net.reduce((a, n) => a + n.amount, 0)).toBe(0);
    expect(g.stack(0) + g.stack(3)).toBe(120);
  });
});

describe("settlement (G5)", () => {
  it("does not split a pot at a folded player's contribution level", () => {
    // Seed 112 / d1684 from the PokerKit differential: three-way tie, a folded
    // player's 100 must be dead money in one 2604 main pot (868 each, no odd chip).
    // Seats: SB 1, BB 2, UTG 3 (folds at 100), seat 4 (deep), button 0. Use the
    // same structure: SB short all-in, three tie for the main pot.
    const g = new Scenario([7937, 626, 11000, 14300, 15100]); // button 0, SB 1, BB 2, UTG 3, HJ 4
    g.deal(
      { 0: ["As", "2s"], 1: ["Ah", "6s"], 2: ["8h", "9h"], 3: ["Ad", "3c"], 4: ["Kd", "4d"] },
      ["Js", "7h", "Jh", "7d", "8s"],
    );
    g.act(3, { kind: "call" });
    g.act(4, { kind: "call" });
    g.act(0, { kind: "raise", amount: 200 });
    g.act(1, { kind: "all_in" }); // 626
    g.act(2, { kind: "call" });
    g.act(3, { kind: "call" });
    g.act(4, { kind: "fold" }); // dead 100
    g.act(0, { kind: "all_in" }); // 7937
    g.act(2, { kind: "call" });
    g.act(3, { kind: "raise", amount: 14300 });
    g.act(2, { kind: "fold" });
    // Board pairs: A-high kickers tie for seats 0, 1 and 3.
    expect(g.stack(1)).toBe(868);
    expect(g.stack(3)).toBe(14300 - 7937 + 868 + 10967); // odd chip of the side pot: first clockwise from button
    expect(g.stack(0)).toBe(868 + 10966);
    // And the displayed pots never show two pots with the same players.
    for (const e of g.events("PotsUpdated")) {
      const keys = e.pots.map((p) => p.eligibleSeats.join());
      for (let i = 1; i < keys.length; i++) expect(keys[i]).not.toBe(keys[i - 1]);
    }
  });
});

describe("illegal actions", () => {
  it("never change engine state, whatever is submitted", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            seat: fc.integer({ min: 0, max: 5 }),
            kind: fc.constantFrom("fold", "check", "call", "bet", "raise", "all_in"),
            amount: fc.integer({ min: -5, max: 5000 }),
          }),
          { minLength: 20, maxLength: 80 },
        ),
        (attempts) => {
          const g = new Scenario([1000, 1000, 1000, 1000]);
          g.deal();
          for (const a of attempts) {
            if (!g.table.handInProgress) break;
            const intent = (a.kind === "bet" || a.kind === "raise" ? { kind: a.kind, amount: a.amount } : { kind: a.kind }) as ActionIntent;
            const before = JSON.stringify(g.table.view());
            try {
              g.act(a.seat, intent);
            } catch (error) {
              expect(error).toBeInstanceOf(IllegalIntentError);
              expect(JSON.stringify(g.table.view())).toBe(before);
            }
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("are rejected for negative, fractional and out-of-turn amounts", () => {
    const g = new Scenario([1000, 1000, 1000]);
    g.deal();
    expect(() => g.act(0, { kind: "raise", amount: -100 })).toThrow(IllegalIntentError);
    expect(() => g.act(0, { kind: "raise", amount: 250.5 })).toThrow();
    expect(() => g.act(1, { kind: "call" })).toThrow(IllegalIntentError);
    expect(EngineTable.isNoDecision(g.table.legalActions()!)).toBe(false);
  });
});
