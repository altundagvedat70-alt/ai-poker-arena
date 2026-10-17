import { describe, expect, it } from "vitest";
import { projectForSeat, projectForSpectator, visibleTo } from "@arena/projector";
import { SeatViewSchema, SpectatorViewSchema } from "@arena/protocol";
import { Harness, ai, human, mixedPolicy } from "./helpers";

describe("autonomous AI table", () => {
  it("plays hundreds of hands unattended with chip integrity intact", () => {
    const h = new Harness().withAis([0, 1, 2, 3, 4, 5]);
    h.aiPolicy = mixedPolicy(42);
    h.actor.start();
    h.playHands(300);
    expect(h.violations).toEqual([]);
    expect(h.actor.tableStatus).not.toBe("paused");
    // Busted AIs were re-bought rather than leaving the table short-handed.
    expect(h.handsStarted.slice(-20).every((r) => r.participants.length === 6)).toBe(true);
  });

  it("re-buys a busted AI at the next boundary within the same seat session", () => {
    const h = new Harness({ buyIn: 2_000 }).withAis([0, 1, 2]);
    h.aiPolicy = (legal) => (legal.raise || legal.bet ? { kind: "all_in" } : legal.canCheck ? { kind: "check" } : { kind: "call" });
    h.actor.start();
    h.playHands(20);
    expect(h.sessionsToppedUp.length).toBeGreaterThan(0);
    const topped = h.sessionsToppedUp[0]!;
    expect(topped.buyInTotal).toBe(4_000);
    expect(h.sessionsClosed.some((s) => s.sessionId === topped.sessionId)).toBe(false);
    expect(h.violations).toEqual([]);
  });

  it("waits with fewer than two players and starts when a second sits", () => {
    const h = new Harness();
    h.actor.setSeatPolicy(0, { refill: ai(0) });
    h.actor.start();
    expect(h.actor.tableStatus).toBe("waiting");
    h.actor.requestSeat(3, ai(3));
    expect(h.actor.tableStatus).toBe("hand_in_progress");
  });

  it("refuses commands issued synchronously from a listener", () => {
    const h = new Harness().withAis([0, 1]);
    let error: unknown = null;
    h.actor.subscribe({
      turn: (t) => {
        try {
          h.actor.submitAction(t.seat, { kind: "call" }, { source: "test", turnId: t.turnId });
        } catch (e) {
          error = e;
        }
      },
    });
    h.actor.start();
    expect(String(error)).toMatch(/Reentrant/);
  });
});

describe("joining", () => {
  it("reserves a seat mid-hand and deals the player in from the next hand only", () => {
    const h = new Harness().withAis([0, 1, 2]);
    h.actor.start();
    const firstHand = h.actor.currentHandId!;
    expect(h.actor.requestSeat(4, human("ada"))).toEqual({ ok: true });
    expect(h.of("SeatChanged").at(-1)!.event).toMatchObject({ seat: 4, status: "reserved" });
    // Not dealt into the hand already in progress.
    expect(h.handsStarted.at(-1)!.participants.map((p) => p.seat)).toEqual([0, 1, 2]);

    h.playHands(1);
    const next = h.untilHandStarts();
    expect(next.handId).not.toBe(firstHand);
    expect(next.participants.map((p) => p.seat)).toContain(4);
    // Her hole cards were sent only as a seat-private event.
    const dealt = h.events.filter((e) => e.handId === next.handId && e.event.type === "HoleCardsDealt");
    expect(dealt.find((e) => e.visibility.kind === "seat" && e.visibility.seat === 4)).toBeDefined();
    expect(dealt.every((e) => e.visibility.kind === "seat")).toBe(true);
  });

  it("refuses an occupied seat and a second seat for the same user", () => {
    const h = new Harness().withAis([0, 1]);
    h.actor.start();
    expect(h.actor.requestSeat(0, human("ada"))).toMatchObject({ ok: false });
    expect(h.actor.requestSeat(3, human("ada"))).toEqual({ ok: true });
    expect(h.actor.requestSeat(4, human("ada"))).toMatchObject({ ok: false, reason: "Already seated at this table" });
  });

  it("lets a human claim a claimable AI seat after the AI finishes its hand", () => {
    const h = new Harness().withAis([0, 1, 2]);
    h.actor.setSeatPolicy(2, { claimable: true });
    h.actor.start();
    expect(h.actor.requestSeat(2, human("ada"))).toEqual({ ok: true });
    expect(h.actor.seatOfUser("user-ada")).toBeNull(); // still the AI's seat this hand
    h.playHands(1);
    h.untilHandStarts();
    expect(h.actor.seatOfUser("user-ada")).toBe(2);
    const closed = h.sessionsClosed.find((s) => s.seat === 2)!;
    expect(closed).toMatchObject({ occupant: ai(2), endReason: "swapped" });
  });
});

describe("leaving", () => {
  it("'after hand' plays the hand out, frees the seat, and the AI refill takes over", () => {
    const h = new Harness().withAis([0, 1, 2]);
    h.actor.requestSeat(3, human("ada"));
    h.actor.setSeatPolicy(3, { refill: null });
    h.actor.start();
    h.actor.leave(3, "after_hand");
    expect(h.of("SeatChanged").at(-1)!.event).toMatchObject({ seat: 3, status: "leaving" });
    // She still acts in this hand.
    const turn = h.untilTurn(3);
    expect(h.actor.submitAction(3, { kind: "call" }, { source: "human", turnId: turn.turnId })).toEqual({ ok: true });
    h.playHands(1);
    h.untilHandStarts();
    const closed = h.sessionsClosed.find((s) => s.occupant.kind === "human")!;
    expect(closed.endReason).toBe("left");
    expect(h.of("SeatChanged").find((e) => e.event.seat === 3 && e.event.status === "empty")!.event.cashOut).toBe(closed.cashOut);
    expect(h.handsStarted.at(-1)!.participants.map((p) => p.seat)).not.toContain(3);
  });

  it("'now' folds on the leaver's turn without moving the action, then frees the seat", () => {
    const h = new Harness().withAis([0, 1, 2, 3, 4]);
    h.thinkMs = 5_000;
    h.actor.requestSeat(5, human("ada"));
    h.actor.start();
    // Button 0, SB 1, BB 2: UTG (seat 3) acts first; Ada at seat 5 acts later.
    const actingBefore = h.actor.openTurn!.seat;
    expect(actingBefore).toBe(3);
    h.actor.leave(5, "now");
    expect(h.actor.openTurn!.seat).toBe(actingBefore);
    h.playHands(1);
    const action = h.events.find((e) => e.event.type === "ActionTaken" && e.event.seat === 5)!;
    expect(action.event).toMatchObject({ source: "leave_now" });
    expect(["check", "fold"]).toContain((action.event as { action: string }).action);
    h.untilHandStarts();
    expect(h.sessionsClosed.some((s) => s.occupant.kind === "human" && s.endReason === "left")).toBe(true);
    expect(h.violations).toEqual([]);
  });

  it("'now' on the leaver's own turn acts immediately", () => {
    const h = new Harness().withAis([0, 1, 2]);
    h.actor.requestSeat(3, human("ada"));
    h.actor.start();
    h.untilTurn(3);
    h.actor.leave(3, "now");
    expect(h.actor.openTurn?.seat).not.toBe(3);
    expect(h.events.filter((e) => e.event.type === "ActionTaken").at(-1)!.event).toMatchObject({ seat: 3, source: "leave_now" });
  });

  it("releases a seat immediately when the player was not dealt in", () => {
    const h = new Harness().withAis([0, 1]);
    h.actor.start();
    h.actor.requestSeat(4, human("ada")); // reserved for next hand
    h.actor.leave(4, "now");
    expect(h.of("SeatChanged").at(-1)!.event).toMatchObject({ seat: 4, status: "empty" });
  });
});

describe("turns and timeouts", () => {
  it("checks or folds for a human who lets the clock run out", () => {
    const h = new Harness({ humanActionMs: 20_000 }).withAis([0, 1, 2]);
    h.actor.requestSeat(3, human("ada"));
    h.actor.start();
    const turn = h.untilTurn(3);
    expect(turn.deadlineAt - h.scheduler.now()).toBeLessThanOrEqual(20_000);
    h.advance(20_000);
    const last = h.events.filter((e) => e.event.type === "ActionTaken").find((e) => (e.event as { seat: number }).seat === 3)!;
    expect(last.event).toMatchObject({ source: "human_timeout" });
  });

  it("falls back for an AI that never answers", () => {
    const h = new Harness({ agentTimeoutMs: 10_000, agentGraceMs: 1_000 }).withAis([0, 1, 2]);
    h.thinkMs = 60_000; // slower than the timeout
    h.actor.start();
    h.advance(11_000);
    expect(h.events.find((e) => e.event.type === "ActionTaken")!.event).toMatchObject({ source: "fallback_timeout" });
  });

  it("rejects stale, foreign and illegal submissions and dedupes repeats", () => {
    const h = new Harness().withAis([0, 1, 2]);
    h.actor.requestSeat(3, human("ada"));
    h.actor.start();
    const turn = h.untilTurn(3);
    expect(h.actor.submitAction(2, { kind: "call" }, { source: "human", turnId: turn.turnId })).toMatchObject({ reason: "NOT_YOUR_TURN" });
    expect(h.actor.submitAction(3, { kind: "call" }, { source: "human", turnId: "old" })).toMatchObject({ reason: "STALE" });
    expect(h.actor.submitAction(3, { kind: "raise", amount: 1 }, { source: "human", turnId: turn.turnId })).toMatchObject({ reason: "ILLEGAL" });
    expect(h.actor.submitAction(3, { kind: "call" }, { source: "human", turnId: turn.turnId })).toEqual({ ok: true });
    expect(h.actor.submitAction(3, { kind: "call" }, { source: "human", turnId: turn.turnId })).toEqual({ ok: true, duplicate: true });
  });
});

describe("disconnects", () => {
  it("keeps a briefly disconnected player dealt in, with the clock running", () => {
    const h = new Harness({ disconnectGraceMs: 30_000 }).withAis([0, 1, 2]);
    h.actor.requestSeat(3, human("ada"));
    h.actor.start();
    h.actor.setConnected("user-ada", false);
    expect(h.of("SeatChanged").at(-1)!.event).toMatchObject({ seat: 3 });
    h.untilTurn(3);
    h.advance(20_000); // her turn times out
    h.actor.setConnected("user-ada", true);
    h.playHands(1);
    expect(h.untilHandStarts().participants.map((p) => p.seat)).toContain(3);
  });

  it("sits out a player still disconnected at a hand boundary, then releases the seat with her chips", () => {
    const h = new Harness({ disconnectGraceMs: 0, sitOutHandsBeforeRelease: 2 }).withAis([0, 1, 2]);
    h.actor.requestSeat(3, human("ada"));
    h.actor.setSeatPolicy(3, { refill: null });
    h.actor.start();
    h.actor.setConnected("user-ada", false);
    h.playHands(1);
    const sittingOut = h.untilHandStarts();
    expect(sittingOut.participants.map((p) => p.seat)).not.toContain(3);
    expect(h.of("SeatChanged").some((e) => e.event.seat === 3 && e.event.status === "sitting_out")).toBe(true);
    h.playHands(3);
    const closed = h.sessionsClosed.find((s) => s.occupant.kind === "human")!;
    expect(closed.endReason).toBe("sat_out");
    expect(closed.cashOut).toBeGreaterThan(0);
    expect(h.violations).toEqual([]);
  });

  it("releases a human who busted and disconnected in the same hand instead of sitting them out", () => {
    const h = new Harness({ disconnectGraceMs: 0 }).withAis([0, 1, 2]);
    h.actor.requestSeat(3, human("ada"));
    h.actor.setSeatPolicy(3, { refill: null });
    h.actor.start();
    // Ada shoves on every turn and drops her connection right after. If she
    // survives the hand she reconnects before the boundary; the hand she loses,
    // she is still disconnected with an empty stack at the boundary.
    h.actor.subscribe({
      turn: (t) => {
        if (t.seat !== 3) return;
        h.scheduler.setTimeout(() => {
          h.actor.submitAction(3, { kind: "all_in" }, { source: "human", turnId: t.turnId });
          h.scheduler.setTimeout(() => h.actor.setConnected("user-ada", false), 1);
        }, 10);
      },
      handEnded: (r) => {
        const ada = r.participants.find((p) => p.seat === 3);
        if (ada && ada.endStack > 0) h.scheduler.setTimeout(() => h.actor.setConnected("user-ada", true), 1);
      },
    });
    for (let i = 0; i < 300 && !h.sessionsClosed.some((s) => s.occupant.kind === "human"); i++) h.playHands(1);
    const closed = h.sessionsClosed.find((s) => s.occupant.kind === "human")!;
    expect(closed).toMatchObject({ endReason: "busted", cashOut: 0 });
    h.playHands(3); // and the table keeps going
    expect(h.violations).toEqual([]);
  });

  it("returns a sitting-out player who reconnects and says they're back", () => {
    const h = new Harness({ disconnectGraceMs: 0, sitOutHandsBeforeRelease: 5 }).withAis([0, 1, 2]);
    h.actor.requestSeat(3, human("ada"));
    h.actor.start();
    h.actor.setConnected("user-ada", false);
    h.playHands(1);
    h.untilHandStarts();
    h.actor.setConnected("user-ada", true);
    h.actor.sitIn("user-ada");
    h.playHands(1);
    expect(h.untilHandStarts().participants.map((p) => p.seat)).toContain(3);
  });
});

describe("operator commands", () => {
  it("applies a model swap at the next hand boundary with separate seat sessions", () => {
    const h = new Harness().withAis([0, 1, 2]);
    h.actor.start();
    const hand = h.actor.currentHandId;
    h.actor.swapOccupant(1, ai(99));
    expect(h.actor.currentHandId).toBe(hand); // the hand is not interrupted
    h.playHands(1);
    h.untilHandStarts();
    const closed = h.sessionsClosed.find((s) => s.seat === 1)!;
    const opened = h.sessionsOpened.filter((s) => s.seat === 1).at(-1)!;
    expect(closed.occupant).toEqual(ai(1));
    expect(opened.occupant).toEqual(ai(99));
    expect(opened.sessionId).not.toBe(closed.sessionId);
  });

  it("pauses after the current hand and resumes on request", () => {
    const h = new Harness().withAis([0, 1, 2]);
    h.actor.start();
    h.actor.pause();
    expect(h.actor.tableStatus).toBe("hand_in_progress");
    h.playHands(1);
    h.advance(60_000);
    expect(h.actor.tableStatus).toBe("paused");
    const started = h.handsStarted.length;
    h.actor.resume();
    expect(h.handsStarted.length).toBe(started + 1);
  });
});

describe("projections from a live table", () => {
  it("give a player only their own cards and spectators none", () => {
    const h = new Harness().withAis([0, 1, 2]);
    h.actor.requestSeat(3, human("ada"));
    h.actor.start();
    h.playHands(1);
    h.untilHandStarts();
    const src = h.actor.projectionSource();
    const own = src.seats.find((s) => s.seat === 3)!.holeCards!;
    const others = src.seats.filter((s) => s.seat !== 3 && s.holeCards).flatMap((s) => s.holeCards!);

    const seatView = SeatViewSchema.parse(projectForSeat(src, 3));
    expect(seatView.you.holeCards).toEqual(own);
    const seatJson = JSON.stringify(seatView);
    for (const card of others) expect(seatJson).not.toContain(`"${card}"`);

    const spectator = SpectatorViewSchema.parse(projectForSpectator(src, { userId: null }));
    expect(spectator.holeCam).toBeNull();
    for (const card of [...own, ...others]) expect(JSON.stringify(spectator)).not.toContain(`"${card}"`);
    // Seat-private events reach only their seat.
    for (const e of h.events.filter((e) => e.visibility.kind === "seat")) {
      expect(visibleTo(e, null)).toBe(false);
    }
  });

  it("enable hole-card cam only for AI-only hands and never for a seated viewer", () => {
    const h = new Harness({ holeCamAllowed: true }).withAis([0, 1, 2]);
    h.actor.start();
    const src = h.actor.projectionSource();
    expect(projectForSpectator(src, { userId: null }).holeCam).toHaveLength(3);

    h.actor.requestSeat(4, human("ada"));
    // Ada is seated (reserved) at this table: no hole cam for her even now.
    expect(projectForSpectator(h.actor.projectionSource(), { userId: "user-ada" }).holeCam).toBeNull();
    h.playHands(1);
    h.untilHandStarts();
    // A human is dealt in: nobody gets hole cam.
    expect(projectForSpectator(h.actor.projectionSource(), { userId: null }).holeCam).toBeNull();
  });
});
