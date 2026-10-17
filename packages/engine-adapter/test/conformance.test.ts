import { describe, expect, it } from "vitest";
import { EngineTable, IllegalIntentError } from "../src";
import { Scenario, cardCode, stackedRandom, FULL_DECK } from "./harness";

/*
 * Rule conformance scenarios: the engine gate from POKER-ENGINE-EVALUATION.md §5.
 * Each block names the defect (in some candidate engine) it guards against.
 */

describe("harness", () => {
  it("stacks the deck the engine deals from", () => {
    const g = new Scenario([1000, 1000, 1000]);
    g.deal({ 0: ["As", "Kd"], 1: ["2c", "7h"], 2: ["Th", "Tc"] }, ["Qs", "Js", "9d", "3c", "4h"]);
    expect(g.table.rawStateForTests.players[0]!.hand).toEqual(["As", "Kd"]);
    expect(g.table.rawStateForTests.players[2]!.hand).toEqual(["Th", "Tc"]);
    g.checkDown();
    expect(g.last("StreetDealt").board).toEqual(["Qs", "Js", "9d", "3c", "4h"]);
  });

  it("maps card codes the same way as the engine", () => {
    expect(FULL_DECK.map(cardCode)).toEqual([...Array(52).keys()]);
    expect(stackedRandom([])).toBeTypeOf("function");
  });
});

describe("preflop blinds (poker-engine-ts #1)", () => {
  it("small blind completes for exactly SB→BB and the big blind keeps the check option", () => {
    const g = new Scenario([1000, 1000, 1000]); // button 0, SB 1, BB 2
    g.deal();
    expect(g.last("HandStarted")).toMatchObject({ buttonSeat: 0, smallBlindSeat: 1, bigBlindSeat: 2 });
    g.expectTurn(0);
    g.act(0, { kind: "call" });
    expect(g.table.legalActions()).toMatchObject({ seat: 1, toCall: 50, call: { amount: 50 } });
    g.act(1, { kind: "call" });
    expect(g.last("ActionTaken")).toMatchObject({ seat: 1, chipsAdded: 50, streetBet: 100 });
    const bb = g.table.legalActions()!;
    expect(bb).toMatchObject({ seat: 2, canCheck: true, toCall: 0, call: null });
    expect(bb.raise).toEqual({ min: 200, max: 1000 });
    g.act(2, { kind: "check" });
    expect(g.last("PotsUpdated").pots).toEqual([{ amount: 300, eligibleSeats: [0, 1, 2] }]);
  });

  it("both blinds calling a raise to 300 makes a 900 pot", () => {
    const g = new Scenario([1000, 1000, 1000]);
    g.deal();
    g.act(0, { kind: "raise", amount: 300 });
    g.act(1, { kind: "call" });
    g.act(2, { kind: "call" });
    expect(g.last("PotsUpdated").pots[0]!.amount).toBe(900);
    expect([g.stack(0), g.stack(1), g.stack(2)]).toEqual([700, 700, 700]);
  });
});

describe("minimum raise (poker-engine-ts #2)", () => {
  it("raise to 300 over a 100 big blind makes the minimum re-raise 500", () => {
    const g = new Scenario([10_000, 10_000, 10_000]);
    g.deal();
    expect(g.table.legalActions()!.raise!.min).toBe(200);
    g.act(0, { kind: "raise", amount: 300 });
    expect(g.table.legalActions()!.raise!.min).toBe(500);
    expect(() => g.act(1, { kind: "raise", amount: 499 })).toThrow(IllegalIntentError);
    g.act(1, { kind: "raise", amount: 1000 });
    expect(g.table.legalActions()!.raise!.min).toBe(1700);
  });

  it("postflop minimum bet is the big blind; smaller bets are rejected unless all-in", () => {
    const g = new Scenario([1000, 1000, 1000]);
    g.deal();
    g.act(0, { kind: "call" });
    g.act(1, { kind: "call" });
    g.act(2, { kind: "check" });
    const legal = g.table.legalActions()!;
    expect(legal.bet).toEqual({ min: 100, max: 900 });
    expect(() => g.act(legal.seat, { kind: "bet", amount: 99 })).toThrow(IllegalIntentError);
  });
});

describe("short all-in (poker-ts min-raise and reopen defects)", () => {
  it("does not reopen betting to a player who already acted, nor lower the minimum raise", () => {
    const s = new Scenario([5000, 5000, 5000, 5000, 650]); // button 0, SB 1, BB 2, UTG 3, seat 4 short
    s.deal();
    s.act(3, { kind: "raise", amount: 400 }); // raise of 300; min re-raise to 700
    expect(s.table.rawStateForTests.minRaise).toBe(700);
    // Seat 4 cannot make a full raise, so its only raise is all-in.
    expect(s.table.legalActions()).toMatchObject({ seat: 4, raise: { min: 650, max: 650 } });
    s.act(4, { kind: "all_in" }); // 650 total: an incomplete raise of 250
    expect(s.last("ActionTaken")).toMatchObject({ seat: 4, action: "raise", streetBet: 650, allIn: true });
    // Players yet to act may still raise, and the minimum is still a full raise over 650.
    expect(s.table.legalActions()).toMatchObject({ seat: 0, raise: { min: 950 } });
    s.act(0, { kind: "fold" });
    s.act(1, { kind: "fold" });
    s.act(2, { kind: "fold" });
    // UTG already acted and faces only 250 more (< the 300 last full raise): call or fold only.
    const utg = s.table.legalActions()!;
    expect(utg).toMatchObject({ seat: 3, toCall: 250, raise: null, bet: null });
    expect(() => s.act(3, { kind: "raise", amount: 1300 })).toThrow(IllegalIntentError);
    expect(() => s.act(3, { kind: "all_in" })).toThrow(IllegalIntentError);
    s.act(3, { kind: "call" });
  });

  it("reopens betting when short all-ins add up to a full raise (TDA rule 47)", () => {
    // The big blind stays in so that a raise has someone to answer it.
    const s = new Scenario([5000, 5000, 5000, 5000, 600, 720]); // UTG 3, seats 4 and 5 short
    s.deal();
    s.act(3, { kind: "raise", amount: 500 }); // raise of 400
    s.act(4, { kind: "all_in" }); // 600: +100
    s.act(5, { kind: "all_in" }); // 720: +120, total +220 over 500 — still short of 400
    s.act(0, { kind: "fold" });
    s.act(1, { kind: "fold" });
    s.act(2, { kind: "call" });
    expect(s.table.legalActions()).toMatchObject({ seat: 3, toCall: 220, raise: null });

    const r = new Scenario([5000, 5000, 5000, 5000, 700, 960]);
    r.deal();
    r.act(3, { kind: "raise", amount: 500 }); // raise of 400
    r.act(4, { kind: "all_in" }); // 700: +200 (incomplete)
    r.act(5, { kind: "all_in" }); // 960: +260 (incomplete); total 460 over UTG ≥ 400
    r.act(0, { kind: "fold" });
    r.act(1, { kind: "fold" });
    r.act(2, { kind: "call" });
    expect(r.table.legalActions()).toMatchObject({ seat: 3, toCall: 460, raise: { min: 1360 } });
  });

  it("offers no raise when every opponent is all-in or folded", () => {
    const g = new Scenario([5000, 5000, 5000, 300]);
    g.deal();
    g.act(3, { kind: "all_in" }); // 300
    g.act(0, { kind: "fold" });
    g.act(1, { kind: "fold" });
    expect(g.table.legalActions()).toMatchObject({ seat: 2, toCall: 200, raise: null });
  });
});

describe("folding", () => {
  it("is not offered when checking is free", () => {
    const g = new Scenario([1000, 1000, 1000]);
    g.deal();
    g.act(0, { kind: "call" });
    g.act(1, { kind: "call" });
    expect(g.table.legalActions()).toMatchObject({ seat: 2, canCheck: true, canFold: false });
    expect(() => g.act(2, { kind: "fold" })).toThrow(IllegalIntentError);
  });
});

describe("side pots (poker-ts #18)", () => {
  it("3-way all-in with unequal stacks builds main and side pots and pays an all-in winner", () => {
    // Button 0 (short, best hand), SB 1 (medium), BB 2 (deep).
    const g = new Scenario([300, 800, 2000]);
    g.deal({ 0: ["Ac", "Ah"], 1: ["Kc", "Kh"], 2: ["Qc", "Qh"] }, ["As", "2c", "7d", "9s", "Js"]);
    g.act(0, { kind: "all_in" });
    g.act(1, { kind: "all_in" });
    g.act(2, { kind: "call" });
    const ended = g.last("HandEnded");
    // Main 900 (300 × 3) to seat 0; side 1000 (500 × 2) to seat 1; seat 2 gets nothing back.
    expect(g.stack(0)).toBe(900);
    expect(g.stack(1)).toBe(1000);
    expect(g.stack(2)).toBe(1200);
    expect(ended.net).toEqual(
      expect.arrayContaining([
        { seat: 0, amount: 600 },
        { seat: 1, amount: 200 },
        { seat: 2, amount: -800 },
      ]),
    );
  });

  it("keeps an all-in player eligible for the main pot while others bet on later streets", () => {
    const g = new Scenario([100, 1000, 1000]);
    g.deal({ 0: ["Ac", "Ah"], 1: ["Kc", "Kh"], 2: ["Qc", "Qh"] }, ["As", "2c", "7d", "9s", "Js"]);
    g.act(0, { kind: "all_in" }); // 100
    g.act(1, { kind: "call" });
    g.act(2, { kind: "check" });
    // Flop: seats 1 and 2 bet into a side pot.
    g.act(1, { kind: "bet", amount: 200 });
    g.act(2, { kind: "call" });
    g.checkDown();
    expect(g.stack(0)).toBe(300); // main pot 3 × 100
    expect(g.stack(1)).toBe(1000 - 100 - 200 + 400); // wins the side pot with kings
  });
});

describe("showdown evaluation (poker-ts #15)", () => {
  it("compares two pair by the best kicker when a third pair is on the board", () => {
    const g = new Scenario([1000, 1000, 1000]);
    // Board 6c 6s Ac As 2d. Seat 0: Kd 3h → AA66K. Seat 1: 3s 3d → AA66 with a 3 kicker
    // (the third pair cannot play). Seat 2: Qh 4h → AA66Q.
    g.deal({ 0: ["Kd", "3h"], 1: ["3s", "3d"], 2: ["Qh", "4h"] }, ["6c", "6s", "Ac", "As", "2d"]);
    g.checkDown();
    expect(g.last("HandEnded").winners.map((w) => w.seat)).toEqual([0]);
    expect(g.stack(0)).toBe(1200);
  });

  it("splits when the board's two pair and kicker play for both (poker-ts #15 hand)", () => {
    const g = new Scenario([1000, null, 1000]);
    g.deal({ 0: ["Td", "Js"], 2: ["3s", "3d"] }, ["6c", "Qc", "Ad", "6s", "Ac"]);
    g.checkDown();
    expect(g.last("HandEnded").winners.map((w) => w.seat).sort()).toEqual([0, 2]);
    expect([g.stack(0), g.stack(2)]).toEqual([1000, 1000]);
  });
});

describe("odd chips", () => {
  it("go to the first winner clockwise from the button", () => {
    // Blinds 25/50 with a 25-chip dead... use an odd pot: SB 1, BB 2, button 0 limps; pot 150 split two ways is even,
    // so make the pot odd with blinds 5/10 and a 3-way chop between seats 1 and 2 only.
    const g = new Scenario([1000, 1000, 1000], { sb: 5, bb: 10 });
    g.deal({ 0: ["2c", "3d"], 1: ["Kd", "Qs"], 2: ["Kh", "Qd"] }, ["As", "Ah", "7c", "8d", "9c"]);
    g.act(0, { kind: "raise", amount: 25 });
    g.act(1, { kind: "call" });
    g.act(2, { kind: "call" });
    // Pot 75 after the button's raise; button folds to a flop bet so the remaining pot is odd.
    g.act(1, { kind: "bet", amount: 10 });
    g.act(2, { kind: "call" });
    g.act(0, { kind: "fold" });
    g.checkDown();
    // Pot = 75 + 20 = 95, split 47/48: the extra chip goes to seat 1 (first clockwise from button 0).
    expect(g.stack(1) - (1000 - 35)).toBe(48);
    expect(g.stack(2) - (1000 - 35)).toBe(47);
  });
});

describe("odd chips across several pots", () => {
  it("splits each side pot separately, each odd chip to the first winner clockwise from the button", () => {
    // Button 0, SB 1, BB 2. SB (Kd 3c) and BB (Kh 2d) tie with kings and tens; three of the pots are split.
    const g = new Scenario([391, 12800, 4100, 4500, 129, 9800]);
    g.deal(
      { 0: ["8c", "4d"], 1: ["3c", "Kd"], 2: ["Kh", "2d"], 3: ["7d", "Jh"], 4: ["6h", "5s"], 5: ["4h", "3d"] },
      ["5c", "Ks", "Td", "Js", "Th"],
    );
    g.act(3, { kind: "call" });
    g.act(4, { kind: "all_in" }); // 129
    g.act(5, { kind: "fold" });
    g.act(0, { kind: "call" }); // 129
    g.act(1, { kind: "all_in" }); // 12800; 8300 comes back uncalled
    g.act(2, { kind: "call" }); // all-in 4100
    g.act(3, { kind: "call" }); // all-in 4500
    g.act(0, { kind: "call" }); // all-in 391
    // Pots: 645 (odd), 1048, 11127 (odd) split SB/BB; 800 to SB over seat 3.
    expect(g.stack(1)).toBe(12800 - 4500 + 323 + 524 + 5564 + 800);
    expect(g.stack(2)).toBe(322 + 524 + 5563);
  });
});

describe("short blinds (a documented difference from PokerKit)", () => {
  it("prices the hand at the full big blind when the big blind is all-in for less", () => {
    const g = new Scenario([1000, 1000, 60]); // BB at seat 2 can only post 60
    g.deal();
    expect(g.last("BlindsPosted").posts).toEqual([
      { seat: 1, blind: "small", amount: 50 },
      { seat: 2, blind: "big", amount: 60 },
    ]);
    expect(g.table.legalActions()).toMatchObject({ seat: 0, toCall: 100, raise: { min: 200 } });
  });
});

describe("short all-in as the first wager of a round", () => {
  it("does not reopen raising to players who already checked", () => {
    const g = new Scenario([1000, 1000, 130]); // button 0, SB 1, BB 2 (short)
    g.deal();
    g.act(0, { kind: "call" });
    g.act(1, { kind: "call" });
    g.act(2, { kind: "check" });
    g.act(1, { kind: "check" });
    g.act(2, { kind: "all_in" }); // bets 30: less than a full bet
    // The button has not acted on this street: it may raise.
    expect(g.table.legalActions()).toMatchObject({ seat: 0, toCall: 30, raise: { min: 130 } });
    g.act(0, { kind: "call" });
    // The small blind checked and faces less than a full bet: call or fold only.
    expect(g.table.legalActions()).toMatchObject({ seat: 1, toCall: 30, raise: null });
  });
});

describe("no-decision turns", () => {
  it("are recognised when every opponent is all-in for less and nothing is owed", () => {
    const g = new Scenario([1000, 1000, 1000, 40]); // button 0, SB 1, BB 2, UTG 3 (short)
    g.deal();
    g.act(3, { kind: "call" }); // all-in for 40, less than the big blind
    g.act(0, { kind: "fold" });
    g.act(1, { kind: "fold" });
    const legal = g.table.legalActions()!;
    expect(legal).toMatchObject({ seat: 2, canCheck: true, bet: null, raise: null });
    expect(EngineTable.isNoDecision(legal)).toBe(true);
  });
});

describe("heads-up", () => {
  it("button posts the small blind, acts first preflop and last postflop", () => {
    const g = new Scenario([1000, null, null, 1000]);
    g.deal();
    const started = g.last("HandStarted");
    expect(started.smallBlindSeat).toBe(started.buttonSeat);
    g.expectTurn(started.buttonSeat);
    g.act(started.buttonSeat, { kind: "call" });
    const bb = started.bigBlindSeat!;
    g.act(bb, { kind: "check" });
    g.expectTurn(bb); // big blind acts first after the flop
  });

  it("alternates the blinds so nobody posts the big blind twice in a row", () => {
    const g = new Scenario([1000, null, null, 1000]);
    const bbs: number[] = [];
    for (let i = 0; i < 6; i++) {
      g.deal();
      bbs.push(g.last("HandStarted").bigBlindSeat!);
      g.checkDown();
    }
    for (let i = 1; i < bbs.length; i++) expect(bbs[i]).not.toBe(bbs[i - 1]);
  });
});

describe("blind rotation with empty seats (finding G1)", () => {
  it("advances the big blind exactly one player per hand", () => {
    const g = new Scenario([null, 1000, null, 1000, 1000, null]);
    const bbs: number[] = [];
    for (let i = 0; i < 6; i++) {
      g.deal();
      const started = g.last("HandStarted");
      bbs.push(started.bigBlindSeat!);
      expect(started.smallBlindSeat).not.toBeNull(); // a live small blind every hand
      g.checkDown();
    }
    expect(bbs).toEqual([4, 1, 3, 4, 1, 3]);
  });

  it("keeps rotating fairly when a player leaves and another joins", () => {
    const g = new Scenario([1000, 1000, 1000, 1000]);
    g.deal(); // button 0, SB 1, BB 2
    g.checkDown();
    g.table.stand("p3", g.tick()); // leaves between hands
    g.deal(); // BB advances to the next remaining player after 2 → 0
    expect(g.last("HandStarted")).toMatchObject({ smallBlindSeat: 2, bigBlindSeat: 0, buttonSeat: 1 });
    g.checkDown();
    g.table.sit(5, "p5", 1000, g.tick());
    g.deal(); // BB → 1
    expect(g.last("HandStarted")).toMatchObject({ smallBlindSeat: 0, bigBlindSeat: 1, buttonSeat: 5 });
    g.checkDown();
  });

  it("skips a busted player in the rotation", () => {
    const g = new Scenario([1000, 1000, 300, 1000]); // seat 2 will bust from the big blind
    g.deal({ 0: ["2c", "7d"], 1: ["3c", "8d"], 2: ["4c", "9d"], 3: ["As", "Ad"] }, ["Ac", "Ah", "Kd", "Kc", "Qs"]);
    expect(g.last("HandStarted").bigBlindSeat).toBe(2);
    g.act(3, { kind: "all_in" });
    g.act(0, { kind: "fold" });
    g.act(1, { kind: "fold" });
    g.act(2, { kind: "call" }); // all-in for 300, loses
    expect(g.stack(2)).toBe(0);
    g.deal();
    expect(g.last("HandStarted").bigBlindSeat).toBe(3);
    expect(g.last("HandStarted").seats.map((s) => s.seat)).toEqual([0, 1, 3]);
  });
});

describe("uncalled bets and runouts", () => {
  it("returns an uncalled bet to the bettor", () => {
    const g = new Scenario([1000, 1000, 1000]);
    g.deal();
    g.act(0, { kind: "raise", amount: 600 });
    g.act(1, { kind: "fold" });
    g.act(2, { kind: "fold" });
    // Button wins blinds: net +150, not +600 less a returned remainder lost.
    expect(g.stack(0)).toBe(1150);
    expect(g.last("HandEnded").net).toEqual(expect.arrayContaining([{ seat: 0, amount: 150 }]));
  });

  it("returns the unmatched part of an all-in that nobody can cover", () => {
    const g = new Scenario([2000, 500, 1000]);
    g.deal({ 0: ["As", "Ad"], 1: ["Ks", "Kd"], 2: ["2c", "7h"] }, ["Qc", "Jd", "4s", "5h", "9c"]);
    g.act(0, { kind: "all_in" }); // 2000
    g.act(1, { kind: "call" }); // all-in 500
    g.act(2, { kind: "fold" });
    expect(g.stack(0)).toBe(2000 + 500 + 100);
    expect(g.stack(1)).toBe(0);
  });

  it("runs the board out when all remaining players are all-in", () => {
    const g = new Scenario([1000, 1000, 1000]);
    g.deal({ 0: ["As", "Ad"], 1: ["Ks", "Kd"], 2: ["2c", "7h"] }, ["Qc", "Jd", "4s", "5h", "9c"]);
    g.act(0, { kind: "all_in" });
    g.act(1, { kind: "all_in" });
    const events = g.act(2, { kind: "fold" });
    const streets = events.filter((e) => e.event.type === "StreetDealt").map((e) => (e.event as { street: string }).street);
    expect(streets).toEqual(["flop", "turn", "river"]);
    expect(g.table.handInProgress).toBe(false);
    expect(g.stack(0)).toBe(2100);
  });
});

describe("leaving", () => {
  it("refuses an engine stand while a hand is in progress (finding G2)", () => {
    const g = new Scenario([1000, 1000, 1000]);
    g.deal();
    expect(() => g.table.stand("p2", g.tick())).toThrow(/dealt into the hand/);
  });

  it("stands a seated player who was not dealt in, mid-hand", () => {
    const g = new Scenario([1000, 1000, 1000]);
    g.deal();
    g.table.sit(4, "late", 500, g.tick());
    expect(g.table.stand("late", g.tick())).toEqual({ seat: 4, cashOut: 500 });
  });

  it("stands a player between hands and reports the chips leaving", () => {
    const g = new Scenario([1000, 1000, 1000]);
    g.deal();
    g.act(0, { kind: "raise", amount: 300 });
    g.act(1, { kind: "fold" });
    g.act(2, { kind: "fold" });
    expect(g.table.stand("p0", g.tick())).toEqual({ seat: 0, cashOut: 1150 });
    expect(g.table.playerForTests(0)).toBeNull();
  });
});
