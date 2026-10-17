import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { PokerEngine, calculateTotalChips, ActionType, type GameState } from "@pokertools/engine";
import type { ActionIntent, LegalActions } from "@arena/protocol";
import { EngineTable, IllegalIntentError, createSeededRandom, generateSeed, type EmittedEvent } from "../src";

/** Small deterministic PRNG for choosing actions (separate from the deck seed). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random legal intent, weighted toward realistic play with frequent all-ins and min-raises. */
export function randomIntent(legal: LegalActions, rand: () => number): ActionIntent {
  const options: ActionIntent[] = legal.canFold ? [{ kind: "fold" }] : [];
  if (legal.canCheck) options.push({ kind: "check" }, { kind: "check" });
  if (legal.call) options.push({ kind: "call" }, { kind: "call" }, { kind: "call" });
  const range = legal.bet ?? legal.raise;
  if (range) {
    const kind = legal.bet ? "bet" : "raise";
    const pick = rand();
    const amount =
      pick < 0.4 ? range.min : pick < 0.6 ? range.max : range.min + Math.floor(rand() * (range.max - range.min + 1));
    options.push({ kind, amount }, { kind: "all_in" });
  }
  return options[Math.floor(rand() * options.length)]!;
}

function currentBet(s: GameState): number {
  let max = 0;
  for (const b of s.currentBets.values()) max = Math.max(max, b);
  return s.street === "PREFLOP" ? Math.max(max, s.bigBlind) : max;
}

/** Ask the engine itself (a dry-run of its reducer) whether it would accept the intent. */
function engineValidates(state: GameState, playerId: string, intent: ActionIntent): boolean {
  const probe = new PokerEngine(state.config);
  (probe as unknown as { currentState: GameState }).currentState = state;
  const type = intent.kind === "bet" ? ActionType.BET : intent.kind === "raise" ? ActionType.RAISE : ActionType.FOLD;
  const amount = "amount" in intent ? intent.amount : 0;
  return probe.validate({ type, playerId, amount } as never).valid;
}

interface RunResult {
  events: EmittedEvent[];
  hands: number;
}

/**
 * Play `hands` hands at a 6-max table with random stacks and random legal
 * actions, asserting invariants after every transition.
 */
function playSession(sessionSeed: number, hands: number, check = true): RunResult {
  const rand = mulberry32(sessionSeed);
  const table = new EngineTable({ smallBlind: 50, bigBlind: 100, maxSeats: 6 });
  let now = 1_000;
  const seatCount = 2 + Math.floor(rand() * 5);
  const seats = [0, 1, 2, 3, 4, 5].sort(() => rand() - 0.5).slice(0, seatCount);
  for (const seat of seats) table.sit(seat, `p${seat}`, 100 + Math.floor(rand() * 4000), (now += 1));
  const deckSeeds = createSeededRandom(sessionSeed.toString(16).padStart(64, "0"));
  const events: EmittedEvent[] = [];
  let played = 0;

  for (let h = 0; h < hands; h++) {
    if (!table.canStartHand()) {
      // Rebuy busted players so the session keeps going.
      for (const p of table.rawStateForTests.players) if (p && p.stack === 0) table.rebuy(p.id, 1000, (now += 1));
      if (!table.canStartHand()) break;
    }
    const totalBefore = calculateTotalChips(table.rawStateForTests);
    const seed = Array.from({ length: 8 }, () => Math.floor(deckSeeds() * 2 ** 32).toString(16).padStart(8, "0")).join("");
    events.push(...table.startHand(`h${h}`, seed, (now += 1)));
    played++;

    let prevPots = table.rawStateForTests.pots;
    for (let guard = 0; guard < 500 && table.handInProgress; guard++) {
      const state = table.rawStateForTests;
      const legal = table.legalActions()!;
      const p = state.players[legal.seat]!;
      const bet = currentBet(state);
      const playerBet = state.currentBets.get(legal.seat) ?? 0;

      if (check) {
        // Call amount is exactly the difference, capped by the stack.
        expect(legal.toCall).toBe(Math.min(Math.max(bet - playerBet, 0), p.stack));
        // Unraised preflop, the big blind may check.
        if (state.street === "PREFLOP" && legal.seat === state.bigBlindSeat && bet === state.bigBlind) {
          expect(legal.canCheck).toBe(true);
        }
        // Minimum raise is a full raise over the current bet unless it is all-in.
        if (legal.raise && legal.raise.min < legal.raise.max) {
          expect(legal.raise.min - bet).toBeGreaterThanOrEqual(state.lastRaiseAmount);
          expect(legal.raise.min - bet).toBeGreaterThanOrEqual(state.bigBlind);
        }
        if (legal.bet && legal.bet.min < legal.bet.max) expect(legal.bet.min).toBe(state.bigBlind);
        // Amounts just outside the range are rejected by both the adapter and the engine.
        const range = legal.raise ?? legal.bet;
        if (range && range.min > bet + 1 && range.min < range.max) {
          const kind = legal.raise ? "raise" : "bet";
          const tooSmall = { kind, amount: range.min - 1 } as ActionIntent;
          expect(() => table.act(legal.seat, tooSmall, "test", now)).toThrow(IllegalIntentError);
          expect(engineValidates(state, p.id, tooSmall)).toBe(false);
        }
      }

      events.push(...table.act(legal.seat, randomIntent(legal, rand), "test", (now += 1)));

      if (check) {
        expect(calculateTotalChips(table.rawStateForTests)).toBe(totalBefore);
        // Pot eligibility only ever shrinks, and only by folding.
        const nextPots = table.rawStateForTests.pots;
        prevPots.forEach((pot, i) => {
          const later = nextPots[i];
          if (!later || table.rawStateForTests.winners) return;
          for (const seat of pot.eligibleSeats) {
            if (!later.eligibleSeats.includes(seat)) {
              expect(table.rawStateForTests.players[seat]?.status).toBe("FOLDED");
            }
          }
        });
        prevPots = nextPots;
      }
    }
    expect(table.handInProgress).toBe(false);
    if (check) {
      expect(calculateTotalChips(table.rawStateForTests)).toBe(totalBefore);
      const ended = events.at(-1)!.event;
      expect(ended.type).toBe("HandEnded");
      if (ended.type === "HandEnded") {
        expect(ended.net.reduce((sum, n) => sum + n.amount, 0)).toBe(0);
        for (const { seat, stack } of ended.stacks) expect(table.playerForTests(seat)?.stack).toBe(stack);
        // Event accuracy: what the events say each seat put in, minus what
        // came back, plus what it won, explains its final stack exactly.
        const handEvents = events.slice(events.findLastIndex((e) => e.event.type === "HandStarted")).map((e) => e.event);
        const started = handEvents[0]!;
        if (started.type !== "HandStarted") throw new Error("unreachable");
        const put = new Map<number, number>();
        for (const e of handEvents) {
          if (e.type === "BlindsPosted") for (const p of e.posts) put.set(p.seat, (put.get(p.seat) ?? 0) + p.amount);
          if (e.type === "ActionTaken") put.set(e.seat, (put.get(e.seat) ?? 0) + e.chipsAdded);
          if (e.type === "UncalledBetReturned") put.set(e.seat, (put.get(e.seat) ?? 0) - e.amount);
        }
        for (const { seat, stack } of started.seats) {
          const won = ended.winners.filter((w) => w.seat === seat).reduce((a, w) => a + w.amount, 0);
          const final = ended.stacks.find((x) => x.seat === seat)!.stack;
          expect(stack - (put.get(seat) ?? 0) + won).toBe(final);
        }
      }
    }
  }
  return { events, hands: played };
}

describe("engine properties", () => {
  it("hold over random sessions (fast-check)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 2 ** 31 - 1 }), (sessionSeed) => {
        playSession(sessionSeed, 25);
      }),
      { numRuns: Number(process.env.PROPERTY_RUNS ?? 400) },
    );
  });

  it("are deterministic: the same seeds and actions produce identical events", () => {
    for (const sessionSeed of [7, 99, 12345]) {
      const a = playSession(sessionSeed, 30, false).events.map((e) => e.event);
      const b = playSession(sessionSeed, 30, false).events.map((e) => e.event);
      expect(a).toEqual(b);
    }
  });

  it("deal different cards for different seeds", () => {
    const deal = (seed: string) => {
      const t = new EngineTable({ smallBlind: 50, bigBlind: 100, maxSeats: 6 });
      t.sit(0, "a", 1000, 1);
      t.sit(1, "b", 1000, 2);
      return t.startHand("h", seed, 3).filter((e) => e.event.type === "HoleCardsDealt").map((e) => e.event);
    };
    expect(deal(generateSeed())).not.toEqual(deal(generateSeed()));
    const fixed = generateSeed();
    expect(deal(fixed)).toEqual(deal(fixed));
  });
});
