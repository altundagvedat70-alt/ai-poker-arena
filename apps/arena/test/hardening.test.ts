import { describe, expect, it, vi } from "vitest";
import { EngineDisagreementError, EngineTable } from "@arena/engine-adapter";
import { projectForSeat } from "@arena/projector";
import { Harness, ai, human } from "./helpers";

/*
 * M1 hardening: Leave Table, consecutive departures, disconnects and
 * reconnects, sit-out returns and rejected submissions. Chip conservation is
 * checked after every hand of every test (see setup.ts).
 */

const actionsOf = (h: Harness, seat: number) =>
  h.events.filter((e) => e.event.type === "ActionTaken" && (e.event as { seat: number }).seat === seat).map((e) => e.event as { action: string; source: string; chipsAdded: number });

describe("Leave Table", () => {
  it("is acknowledged at once, asks nothing more, checks when free and folds when facing a bet", () => {
    const h = new Harness().withAis([0, 1, 2, 3, 4]);
    h.thinkMs = 3_000;
    h.actor.requestSeat(5, human("ada"));
    h.actor.start();
    const turnsBefore = h.turns.length;
    expect(h.actor.leave(5)).toEqual({ ok: true }); // default mode: Leave Table
    expect(h.of("SeatChanged").at(-1)!.event).toMatchObject({ seat: 5, status: "leaving" });
    // Still seated, shown as leaving, cards still in front of her.
    const view = projectForSeat(h.actor.projectionSource(), 5);
    expect(view.seats[5]).toMatchObject({ status: "leaving", inHand: true });
    h.playHands(1);
    // No turn was ever offered to her after she left.
    expect(h.turns.slice(turnsBefore).some((t) => t.seat === 5)).toBe(false);
    const acted = actionsOf(h, 5);
    expect(acted.length).toBeGreaterThan(0);
    for (const a of acted) {
      expect(a.source).toBe("leave_now");
      expect(["check", "fold"]).toContain(a.action);
      expect(a.chipsAdded).toBe(0);
    }
  });

  it("keeps the leaver seated until the hand settles, pays any pot they win, then cashes out", () => {
    const h = new Harness({ buyIn: 2_000 }).withAis([0, 1, 2]);
    // AIs shove whenever they can; Ada calls all-in once, then leaves while all-in.
    h.aiPolicy = (legal) => (legal.raise || legal.bet ? { kind: "all_in" } : legal.canCheck ? { kind: "check" } : { kind: "call" });
    h.actor.requestSeat(3, human("ada"));
    h.actor.setSeatPolicy(3, { refill: null });
    h.actor.start();
    let left = false;
    h.actor.subscribe({
      turn: (t) => {
        if (t.seat !== 3 || left) return;
        h.scheduler.setTimeout(() => {
          h.actor.submitAction(3, t.legal.call ? { kind: "call" } : { kind: "check" }, { source: "human", turnId: t.turnId });
          h.scheduler.setTimeout(() => {
            left = true;
            h.actor.leave(3);
          }, 1);
        }, 10);
      },
    });
    for (let i = 0; i < 50 && !h.sessionsClosed.some((s) => s.occupant.kind === "human"); i++) h.playHands(1);
    const closed = h.sessionsClosed.find((s) => s.occupant.kind === "human")!;
    expect(closed.endReason).toBe("left");
    // Cash-out equals her stack at the end of the hand she left in.
    const lastHand = h.handsEnded.filter((r) => r.participants.some((p) => p.sessionId === closed.sessionId)).at(-1)!;
    expect(closed.cashOut).toBe(lastHand.participants.find((p) => p.sessionId === closed.sessionId)!.endStack);
    // The seat was freed between hands, not mid-hand.
    const freed = h.of("SeatChanged").find((e) => e.event.seat === 3 && e.event.status === "empty")!;
    expect(h.actor.currentHandId === null || freed.handId === lastHand.handId).toBe(true);
  });

  it("is safe across disconnects and reconnects while leaving", () => {
    const h = new Harness({ disconnectGraceMs: 0 }).withAis([0, 1, 2]);
    h.actor.requestSeat(3, human("ada"));
    h.actor.setSeatPolicy(3, { refill: null });
    h.actor.start();
    h.actor.leave(3);
    h.actor.setConnected("user-ada", false);
    h.actor.setConnected("user-ada", true);
    h.actor.setConnected("user-ada", false);
    h.playHands(1);
    h.untilHandStarts();
    expect(h.sessionsClosed.find((s) => s.occupant.kind === "human")).toMatchObject({ endReason: "left" });
    // Reconnecting after leaving does nothing to the table.
    h.actor.setConnected("user-ada", true);
    expect(h.actor.seatOfUser("user-ada")).toBeNull();
  });

  it("'after_hand' remains available: the player keeps acting until the hand ends", () => {
    const h = new Harness().withAis([0, 1, 2]);
    h.actor.requestSeat(3, human("ada"));
    h.actor.start();
    h.actor.leave(3, "after_hand");
    const turn = h.untilTurn(3);
    expect(h.actor.submitAction(3, { kind: "call" }, { source: "human", turnId: turn.turnId })).toEqual({ ok: true });
  });
});

describe("multiple departures", () => {
  it("several players leaving in the same hand and the next ones: the game goes on, then waits", () => {
    const h = new Harness();
    for (const [seat, name] of [[0, "a"], [1, "b"], [2, "c"], [3, "d"], [4, "e"]] as const) h.actor.requestSeat(seat, human(name));
    h.actor.requestSeat(5, ai(5));
    h.actor.start();
    // Humans just check or call when asked.
    h.actor.subscribe({
      turn: (t) => {
        if (t.occupant.kind === "human") {
          h.scheduler.setTimeout(() => h.actor.submitAction(t.seat, t.legal.canCheck ? { kind: "check" } : { kind: "call" }, { source: "human", turnId: t.turnId }), 5);
        }
      },
    });
    // The first requests start a heads-up hand at once; play into a full six-handed hand.
    h.playHands(1);
    expect(h.untilHandStarts().participants).toHaveLength(6);
    h.actor.leave(0);
    h.actor.leave(1);
    h.actor.leave(2);
    h.playHands(1);
    const next = h.untilHandStarts();
    expect(next.participants.map((p) => p.seat).sort()).toEqual([3, 4, 5]);
    h.actor.leave(3);
    h.actor.leave(4);
    h.playHands(1);
    h.advance(10_000);
    expect(h.actor.tableStatus).toBe("waiting"); // one player left
    expect(h.sessionsClosed.filter((s) => s.endReason === "left").map((s) => s.seat).sort()).toEqual([0, 1, 2, 3, 4]);
  });
});

describe("disconnects", () => {
  it("a user who disconnects while their seat is reserved is sat out, not dealt in to time out", () => {
    const h = new Harness({ disconnectGraceMs: 0 }).withAis([0, 1, 2]);
    h.actor.start();
    h.actor.requestSeat(3, human("ada")); // reserved for the next hand
    h.actor.setConnected("user-ada", false);
    h.playHands(1);
    h.untilHandStarts(); // she is seated at this boundary, disconnected
    h.playHands(1);
    const hand = h.untilHandStarts();
    expect(hand.participants.map((p) => p.seat)).not.toContain(3);
    expect(h.of("SeatChanged").some((e) => e.event.seat === 3 && e.event.status === "sitting_out")).toBe(true);
  });

  it("a user who disconnects while claiming an AI seat takes it disconnected", () => {
    const h = new Harness({ disconnectGraceMs: 0 }).withAis([0, 1, 2, 3]);
    h.actor.setSeatPolicy(3, { claimable: true });
    h.actor.start();
    h.actor.requestSeat(3, human("ada"));
    h.actor.setConnected("user-ada", false);
    h.playHands(1);
    h.untilHandStarts();
    expect(h.actor.projectionSource().seats[3]).toMatchObject({ connected: false });
  });

  it("reconnecting mid-turn keeps the same turn and deadline", () => {
    const h = new Harness().withAis([0, 1, 2]);
    h.actor.requestSeat(3, human("ada"));
    h.actor.start();
    const turn = h.untilTurn(3);
    h.actor.setConnected("user-ada", false);
    h.advance(5_000);
    h.actor.setConnected("user-ada", true);
    expect(h.actor.openTurn).toMatchObject({ turnId: turn.turnId, deadlineAt: turn.deadlineAt });
    expect(h.actor.submitAction(3, { kind: "call" }, { source: "human", turnId: turn.turnId })).toEqual({ ok: true });
  });

  it("a returning sit-out player is dealt in without posting anything extra", () => {
    const h = new Harness({ disconnectGraceMs: 0, sitOutHandsBeforeRelease: 10 }).withAis([0, 1, 2]);
    h.actor.requestSeat(3, human("ada"));
    h.actor.start();
    h.actor.setConnected("user-ada", false);
    h.playHands(2);
    const held = h.actor.projectionSource().seats[3]!;
    expect(held.status).toBe("sitting_out");
    h.actor.setConnected("user-ada", true);
    h.actor.sitIn("user-ada");
    h.playHands(1);
    const back = h.untilHandStarts();
    const ada = back.participants.find((p) => p.seat === 3)!;
    expect(ada.startStack).toBe(held.stack);
    const posts = h.events.filter((e) => e.handId === back.handId && e.event.type === "BlindsPosted")[0]!.event as {
      posts: { seat: number }[];
    };
    // She posts only if the rotation puts a blind on her this hand (no penalty post).
    expect(posts.posts.length).toBeLessThanOrEqual(2);
  });
});

describe("rejected submissions", () => {
  it("leave no trace: same version, same open turn, same deadline", () => {
    const h = new Harness().withAis([0, 1, 2]);
    h.actor.requestSeat(3, human("ada"));
    h.actor.start();
    const turn = h.untilTurn(3);
    const version = h.actor.version;
    const eventCount = h.events.length;
    for (const intent of [
      { kind: "raise", amount: 1 },
      { kind: "bet", amount: 500 },
      { kind: "check" },
      { kind: "raise", amount: 10_000_000 },
    ] as const) {
      expect(h.actor.submitAction(3, intent, { source: "human", turnId: turn.turnId })).toMatchObject({ ok: false, reason: "ILLEGAL" });
    }
    expect(h.actor.version).toBe(version);
    expect(h.events.length).toBe(eventCount);
    expect(h.actor.openTurn).toMatchObject({ turnId: turn.turnId, deadlineAt: turn.deadlineAt, seat: 3 });
  });
});

describe("engine faults", () => {
  it("freeze the table instead of crashing or continuing from an unverified state", () => {
    const h = new Harness().withAis([0, 1, 2]);
    const faults: unknown[] = [];
    h.actor.subscribe({ engineFault: (f) => faults.push(f) });
    h.actor.start();
    h.actor.requestSeat(3, human("ada"));
    h.playHands(1);
    const turn = h.untilTurn(3);
    const spy = vi.spyOn(EngineTable.prototype, "act").mockImplementationOnce(() => {
      throw new EngineDisagreementError("simulated disagreement", null);
    });
    expect(h.actor.submitAction(3, { kind: "call" }, { source: "human", turnId: turn.turnId })).toMatchObject({ ok: false });
    spy.mockRestore();
    expect(faults).toHaveLength(1);
    expect(h.actor.tableStatus).toBe("paused");
    expect(h.actor.openTurn).toBeNull();
    const ended = h.handsEnded.length;
    h.advance(600_000);
    expect(h.handsEnded.length).toBe(ended); // nothing moves until a restart
    h.actor.resume();
    expect(h.actor.tableStatus).toBe("paused");
  });
});
