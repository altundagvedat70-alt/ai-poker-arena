import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EngineTable } from "@arena/engine-adapter";
import type { HandEvent } from "@arena/protocol";
import { CATEGORIES, chenScore, compare, evaluate, preflopCategory, readPostflop, texture, type Card } from "../src/agents/hunter/cards";

const h = (s: string) => s.split(" ") as [Card, Card];
const b = (s: string) => s.split(" ");
const cat = (cards: string) => CATEGORIES[evaluate(cards.split(" ")).category];

describe("Hunter absolute hand ranking", () => {
  it("ranks every category, including wheels and board-dependent hands", () => {
    expect(cat("As Ks Qs Js Ts 2d 3c")).toBe("Straight Flush");
    expect(evaluate(b("As 2s 3s 4s 5s Kd Kc"))).toEqual({ category: 8, ranks: [5] });
    expect(cat("9c 9d 9h 9s Ad")).toBe("Four of a Kind");
    expect(evaluate(b("Kc Kd Kh 9s 9d 9h 2c"))).toEqual({ category: 6, ranks: [13, 9] });
    expect(cat("2h 7h 9h Jh Kh As Ad")).toBe("Flush");
    expect(evaluate(b("Ah 2d 3c 4s 5h 9d Kc"))).toEqual({ category: 4, ranks: [5] });
    expect(evaluate(b("Ah 2d 3c 4s 5h 6d Kc"))).toEqual({ category: 4, ranks: [6] });
    expect(evaluate(b("Ah Kd Qc Js Th 2d 3c"))).toEqual({ category: 4, ranks: [14] });
    expect(cat("7c 7d 7h Ks 2d")).toBe("Three of a Kind");
    expect(evaluate(b("Ac Ad Kh Ks Qd Qc 2h"))).toEqual({ category: 2, ranks: [14, 13, 12] });
    expect(evaluate(b("9c 9d 4h 7s 2d"))).toEqual({ category: 1, ranks: [9, 7, 4, 2] });
    expect(evaluate(b("Ac Jd 9h 7s 2d 3c 4h"))).toEqual({ category: 0, ranks: [14, 11, 9, 7, 4] });
    expect(compare(evaluate(b("Ah Kd 9c 9s 2h")), evaluate(b("Qh Jd 9d 9h 2c")))).toBeGreaterThan(0);
  });
  it("agrees with the engine's showdown evaluator on thousands of hands (winners, rank names, best five)", () => {
    let showdowns = 0, splits = 0;
    const seen = new Set<string>();
    for (let t = 0; t < 2500; t++) {
      const players = 2 + (t % 5), table = new EngineTable({ smallBlind: 1, bigBlind: 2, maxSeats: 6 });
      for (let s = 0; s < players; s++) table.sit(s, `p${s}`, 100, 0);
      const events = table.startHand(`h${t}`, createHash("sha256").update(`cards/${t}`).digest("hex"), 0).map(e => e.event);
      while (table.handInProgress) {
        const legal = table.legalActions()!;
        events.push(...table.act(legal.seat, legal.canCheck ? { kind: "check" } : { kind: "call" }, "model", 0).map(e => e.event));
      }
      const hole = new Map(events.flatMap(e => e.type === "HoleCardsDealt" ? [[e.seat, [...e.cards]] as const] : []));
      const board = (events.filter(e => e.type === "StreetDealt").at(-1) as Extract<HandEvent, { type: "StreetDealt" }>).board;
      const ended = events.find(e => e.type === "HandEnded") as Extract<HandEvent, { type: "HandEnded" }>;
      const values = [...hole.entries()].map(([seat, cards]) => ({ seat, value: evaluate([...cards, ...board]) }));
      const best = values.reduce((a, v) => compare(v.value, a.value) > 0 ? v : a);
      const ours = values.filter(v => compare(v.value, best.value) === 0).map(v => v.seat).sort();
      expect(ended.winners.map(w => w.seat).sort()).toEqual(ours);
      for (const w of ended.winners) {
        expect(w.handRank).toBe(CATEGORIES[best.value.category]);
        expect(compare(evaluate(w.bestHand!), best.value)).toBe(0);
      }
      seen.add(w0(ended)); showdowns++; if (ours.length > 1) splits++;
    }
    expect(showdowns).toBe(2500);expect(splits).toBeGreaterThan(20);
    for (const c of CATEGORIES.slice(0, 7)) expect(seen, c).toContain(c);
  });
});
const w0 = (e: Extract<HandEvent, { type: "HandEnded" }>) => e.winners[0]!.handRank!;

describe("Hunter preflop categories (Chen-formula heuristic)", () => {
  it("scores and buckets classic holdings", () => {
    expect(chenScore(h("As Ad"))).toBe(20);expect(chenScore(h("Ks Kd"))).toBe(16);expect(chenScore(h("2s 2d"))).toBe(5);
    expect(chenScore(h("As Ks"))).toBe(12);expect(chenScore(h("Ah Kd"))).toBe(10);expect(chenScore(h("7s 2d"))).toBe(-1);
    expect(chenScore(h("Ts 9s"))).toBe(8);expect(chenScore(h("5h 4h"))).toBe(6);
    expect([h("As Ad"), h("Qs Qd"), h("As Ks")].map(preflopCategory)).toEqual(["premium", "premium", "premium"]);
    // JJ scores 12, the premium threshold; AKo scores 10.
    expect(preflopCategory(h("Js Jd"))).toBe("premium");
    expect([h("Ah Kd"), h("Ts Td"), h("Ah Qh")].map(preflopCategory)).toEqual(["strong", "strong", "strong"]);
    expect(preflopCategory(h("Ts 9s"))).toBe("playable");expect(preflopCategory(h("5h 4h"))).toBe("speculative");expect(preflopCategory(h("7s 2d"))).toBe("weak");
  });
});

describe("Hunter relative postflop strength", () => {
  const read = (hole: string, board: string) => readPostflop(h(hole), b(board));
  it("separates board-only made hands from hands the hole cards make", () => {
    // Board straight; neither hole card improves it: both players chop.
    expect(read("2c 3d", "5h 6s 7d 8c 9h")).toMatchObject({ absolute: { category: "Straight" }, boardOnly: true, holeContributes: false, relative: "weak" });
    // A higher straight with a hole card is real.
    expect(read("Tc 2d", "5h 6s 7d 8c 9h")).toMatchObject({ absolute: { category: "Straight", ranks: [10] }, boardOnly: false, holeContributes: true, relative: "monster" });
    // Board flush; a lower hole heart does not play.
    expect(read("2h 3c", "Ah Kh 9h 7h 5h")).toMatchObject({ boardOnly: true, relative: "weak" });
    // Board quads: hole cards only kick.
    expect(read("Kc Qd", "9c 9d 9h 9s 2c")).toMatchObject({ absolute: { category: "Four of a Kind" }, holeContributes: false });
  });
  it("handles wheel straights and wheel draws", () => {
    expect(read("Ac 2d", "3h 4s 5d Kc 9h")).toMatchObject({ absolute: { category: "Straight", ranks: [5] }, holeContributes: true, relative: "monster" });
    expect(read("Ac 2d", "3h 4s Kd")).toMatchObject({ draws: { gutshot: true, openEnded: false, outs: 4 } });
  });
  it("reads paired and double-paired boards and counterfeited two pair", () => {
    // Paired board: trips with one hole card is strong with a good kicker; a set is a monster.
    expect(read("Kc Qd", "9c 9h 4s")).toMatchObject({ absolute: { category: "One Pair" }, holeContributes: false, relative: "weak" });
    expect(read("Jc 7d", "9c 9h 4s")).toMatchObject({ holeContributes: false, relative: "air" });
    expect(read("As 9d", "9c 9h 4s")).toMatchObject({ absolute: { category: "Three of a Kind" }, relative: "strong" });
    expect(read("9s 9d", "9c Kh 4s")).toMatchObject({ absolute: { category: "Three of a Kind" }, relative: "monster" });
    // Double-paired board: the hand is the board's two pair plus an ace kicker.
    expect(read("Ac 3d", "9c 9h Kd Ks 2c")).toMatchObject({ absolute: { category: "Two Pair", ranks: [13, 9, 14] }, holeContributes: false, counterfeited: true, relative: "weak" });
    // Counterfeited: 5-6 made two pair on the flop, but the turn and river pair the board higher.
    expect(read("5c 6d", "5h 6s Kd")).toMatchObject({ absolute: { category: "Two Pair" }, counterfeited: false, relative: "monster" });
    expect(read("5c 6d", "5h 6s 9d 9c Kh")).toMatchObject({ absolute: { category: "Two Pair", ranks: [9, 6, 13] }, counterfeited: true, pair: "bottom", relative: "weak" });
    // Pocket pair below a board pair: counterfeited, not a monster.
    expect(read("8c 8d", "9h 9s 3d")).toMatchObject({ absolute: { category: "Two Pair" }, counterfeited: true, relative: "medium" });
  });
  it("finds flush, open-ended and gutshot draws, and none on the river", () => {
    expect(read("Ah 5h", "Kh 9h 2c")).toMatchObject({ draws: { flush: true, outs: 9 }, relative: "draw" });
    expect(read("8c 9d", "7h 6s 2c")).toMatchObject({ draws: { openEnded: true, gutshot: false, outs: 8 }, relative: "draw" });
    expect(read("8c 9d", "Jh 7s 2c")).toMatchObject({ draws: { gutshot: true, outs: 4 }, relative: "air" });
    expect(read("8h 9h", "7h 6h 2c")).toMatchObject({ draws: { flush: true, openEnded: true }, relative: "draw" });
    expect(read("8h 9d", "7h 6s 2h Kc Ac")).toMatchObject({ draws: { flush: false, openEnded: false, gutshot: false, outs: 0 }, relative: "air" });
    // A straight made only by the board plus the out card does not count as an out.
    expect(read("2c 2d", "6h 7s 8d")).toMatchObject({ draws: { openEnded: false } });
  });
  it("scales one-pair strength with board position, kicker and texture", () => {
    expect(read("Ac Kd", "Ah 7s 2d")).toMatchObject({ pair: "top", kicker: 13, relative: "strong" });
    expect(read("As 4d", "Ah 7s 2d")).toMatchObject({ pair: "top", kicker: 4, relative: "medium" });
    expect(read("Qc Qd", "Jh 7s 2d")).toMatchObject({ pair: "overpair", relative: "strong" });
    expect(read("7c 8d", "Ah 7s 2d")).toMatchObject({ pair: "second", relative: "medium" });
    expect(read("2c 8d", "Ah 7s 2d")).toMatchObject({ pair: "bottom", relative: "weak" });
    expect(read("3c 3d", "Ah 7s 5d")).toMatchObject({ pair: "underpair", relative: "weak" });
    expect(read("Kc Qd", "9h 7s 2d")).toMatchObject({ pair: "none", relative: "air" });
    // A monotone board devalues top pair without a flush.
    expect(read("Ac Kd", "Ah 7h 2h")).toMatchObject({ pair: "top", relative: "medium" });
    expect(texture(b("Ah 7h 2h"))).toMatchObject({ monotone: true, flushPossible: true, paired: false });
    expect(texture(b("9c 9h Kd Ks 2c"))).toMatchObject({ paired: true, doublePaired: true });
    expect(texture(b("8h 7d 6c"))).toMatchObject({ straightPossible: true });
  });
});
