import { describe, expect, it } from "vitest";
import type { HandEvent } from "@arena/protocol";
import { participantFlags } from "../src";

const started: HandEvent = {
  type: "HandStarted",
  handId: "h",
  handNo: 1,
  buttonSeat: 0,
  smallBlindSeat: 1,
  bigBlindSeat: 2,
  smallBlind: 50,
  bigBlind: 100,
  seats: [0, 1, 2].map((seat) => ({ seat, stack: 1000 })),
  seedCommitment: "x",
};

const act = (seat: number, action: "fold" | "check" | "call" | "bet" | "raise", streetBet = 0, source = "model"): HandEvent => ({
  type: "ActionTaken",
  seat,
  action,
  chipsAdded: 0,
  streetBet,
  allIn: false,
  stackAfter: 0,
  source: source as never,
});

const flop: HandEvent = { type: "StreetDealt", street: "flop", cards: ["2c", "3d", "4h"], board: ["2c", "3d", "4h"] };
const end = (winners: number[]): HandEvent => ({
  type: "HandEnded",
  handId: "h",
  winners: winners.map((seat) => ({ seat, amount: 1, handRank: null, bestHand: null })),
  net: [],
  stacks: [],
  seed: "s",
});

describe("participant flags", () => {
  it("counts limps and raises as VPIP, only raises as PFR, and not a big blind check", () => {
    const flags = participantFlags([started, act(0, "raise", 300), act(1, "call", 300), act(2, "fold"), end([0])]);
    expect(flags.map((f) => [f.seat, f.vpip, f.pfr])).toEqual([
      [0, true, true],
      [1, true, false],
      [2, false, false],
    ]);

    const limped = participantFlags([started, act(0, "call", 100), act(1, "call", 100), act(2, "check", 100), flop, end([2])]);
    expect(limped.find((f) => f.seat === 2)).toMatchObject({ vpip: false, pfr: false, sawFlop: true });
  });

  it("marks showdowns, showdown wins and postflop aggression", () => {
    const flags = participantFlags([
      started,
      act(0, "call", 100),
      act(1, "fold"),
      act(2, "check", 100),
      flop,
      act(2, "bet", 100),
      act(0, "raise", 300),
      act(2, "call", 300),
      end([2]),
    ]);
    expect(flags.find((f) => f.seat === 0)).toMatchObject({ sawFlop: true, wentToShowdown: true, wonAtShowdown: false });
    expect(flags.find((f) => f.seat === 2)).toMatchObject({ wentToShowdown: true, wonAtShowdown: true });
    expect(flags.find((f) => f.seat === 2)!.postflop).toEqual({ bets: 1, raises: 0, calls: 1, checks: 0, folds: 0 });
    expect(flags.find((f) => f.seat === 1)).toMatchObject({ sawFlop: false, wentToShowdown: false });
  });

  it("ignores checks the table applied automatically", () => {
    const flags = participantFlags([started, act(0, "call", 100), act(1, "call", 100), act(2, "check", 100, "auto"), end([0])]);
    expect(flags.find((f) => f.seat === 2)).toMatchObject({ vpip: false });
  });
});
