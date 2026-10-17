import { describe, expect, it } from "vitest";
import type { PublicEvent, ServerMessage, SpectatorView } from "@arena/protocol";
import { AnimationQueue, type Timers } from "../src/lib/live/animation";
import { initialState, reduce } from "../src/lib/live/reducer";
import { ArenaSocket, type SocketLike } from "../src/lib/live/socket";

/*
 * Spectator client logic, without a browser: the resumable socket's
 * sequencing, the reducer, and the animation queue's commit order.
 */

function view(handNo: number, stateVersion: number, stacks = [10_000, 10_000, 10_000, 10_000, 10_000, 10_000]): SpectatorView {
  return {
    tableId: "t",
    tableName: "Deep Field I",
    status: "hand_in_progress",
    stateVersion,
    handId: `h${handNo}`,
    handNo,
    street: "preflop",
    buttonSeat: 0,
    smallBlind: 50,
    bigBlind: 100,
    board: [],
    pots: [],
    actionTo: null,
    turnDeadlineAt: null,
    seats: stacks.map((stack, seat) => ({ seat, occupant: { kind: "ai", label: `M${seat}`, modelId: `m/${seat}` }, status: "active", connected: true, stack, streetBet: 0, inHand: true, hasCards: true, shownCards: null })),
    role: "spectator",
    holeCam: null,
  };
}

const event = (seq: number, e: PublicEvent, v = view(1, seq)): ServerMessage => ({ type: "event", seq, runId: "r1", event: e, view: v });
const snapshot = (seq: number, v: SpectatorView | null = view(1, seq)): ServerMessage => ({ type: "snapshot", seq, run: null, view: v, status: null, recentHands: [], recentDecisions: [] });
const turn = (seat: number): PublicEvent => ({ type: "TurnStarted", seat, street: "preflop" });

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: unknown[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.onclose?.({});
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  deliver(m: ServerMessage) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
}

function harness() {
  const sockets: FakeSocket[] = [];
  const applied: ServerMessage[] = [];
  const connection: string[] = [];
  const socket = new ArenaSocket("ws://x/live", { onMessage: (m) => applied.push(m), onConnection: (c) => connection.push(c) }, () => {
    const s = new FakeSocket();
    sockets.push(s);
    return s;
  });
  return { socket, sockets, applied, connection };
}

describe("ArenaSocket", () => {
  it("applies messages strictly in order: nothing before the snapshot, duplicates dropped, gaps trigger a resume", () => {
    const h = harness();
    h.socket.start();
    const s = h.sockets[0]!;
    s.open();
    expect(s.sent[0]).toEqual({ type: "resume", epoch: null, lastSeq: null });
    s.deliver({ type: "hello", protocol: 1, epoch: "e1", serverTime: 1 });
    s.deliver(event(4, turn(1))); // before the snapshot: already included in it
    s.deliver(snapshot(4));
    s.deliver(event(5, turn(2)));
    s.deliver(event(5, turn(2))); // duplicate
    s.deliver(event(7, turn(3))); // gap: 6 is missing
    expect(s.sent.at(-1)).toEqual({ type: "resume", epoch: "e1", lastSeq: 5 });
    s.deliver(event(6, turn(4)));
    s.deliver(event(7, turn(3)));
    const seqs = h.applied.filter((m) => m.type !== "hello").map((m) => (m as { seq: number }).seq);
    expect(seqs).toEqual([4, 5, 6, 7]);
    expect(h.socket.stats).toMatchObject({ duplicates: 1, gaps: 1 });
    h.socket.stop();
  });

  it("reconnects and resumes from the last applied message; a restarted server (new epoch) resets", async () => {
    const h = harness();
    h.socket.start();
    const first = h.sockets[0]!;
    first.open();
    first.deliver({ type: "hello", protocol: 1, epoch: "e1", serverTime: 1 });
    first.deliver(snapshot(10));
    first.deliver(event(11, turn(0)));
    first.close(); // connection lost
    expect(h.connection.at(-1)).toBe("reconnecting");
    await new Promise((r) => setTimeout(r, 700));
    const second = h.sockets[1]!;
    second.open();
    expect(second.sent[0]).toEqual({ type: "resume", epoch: "e1", lastSeq: 11 });
    second.deliver({ type: "hello", protocol: 1, epoch: "e2", serverTime: 2 }); // the server restarted
    second.deliver(event(3, turn(1))); // ignored until the new epoch's snapshot
    second.deliver(snapshot(3));
    expect(h.applied.at(-1)).toMatchObject({ type: "snapshot", seq: 3 });
    expect(h.connection.at(-1)).toBe("live");
    h.socket.stop();
  });

  it("retries when a connection attempt errors without ever closing (Node's WebSocket on a refused port)", async () => {
    const h = harness();
    h.socket.start();
    const first = h.sockets[0]!;
    first.onerror?.({}); // refused: error only, readyState stays CONNECTING
    await new Promise((r) => setTimeout(r, 700));
    expect(h.sockets.length).toBe(2);
    h.sockets[1]!.open();
    expect(h.sockets[1]!.sent[0]).toMatchObject({ type: "resume" });
    h.socket.stop();
  });

  it("ignores messages that fail the protocol schema", () => {
    const h = harness();
    h.socket.start();
    const s = h.sockets[0]!;
    s.open();
    s.deliver(snapshot(1));
    s.onmessage?.({ data: JSON.stringify({ type: "event", seq: 2, runId: "r", event: { type: "HoleCardsDealt", seat: 1, cards: ["As", "Kd"] }, view: view(1, 2) }) });
    s.onmessage?.({ data: "not json" });
    expect(h.socket.stats.invalid).toBe(2);
    expect(h.applied.filter((m) => m.type === "event")).toHaveLength(0);
    h.socket.stop();
  });
});

describe("reducer", () => {
  it("keeps the server's view, logs actions, and annotates them with the decision's latency and cost", () => {
    let s = reduce(initialState, { type: "message", message: snapshot(1), now: 0 });
    s = reduce(s, { type: "message", message: event(2, { type: "HandStarted", handId: "h1", handNo: 1, buttonSeat: 0, smallBlindSeat: 1, bigBlindSeat: 2, smallBlind: 50, bigBlind: 100, seats: [], seedCommitment: "c" }), now: 1 });
    const v = view(1, 3, [10_000, 10_000, 10_000, 9_700, 10_000, 10_000]);
    s = reduce(s, { type: "message", message: event(3, { type: "ActionTaken", seat: 3, action: "raise", chipsAdded: 300, streetBet: 300, allIn: false, stackAfter: 9_700, source: "model" }, v), now: 2 });
    expect(s.view).toBe(v);
    expect(s.log.at(-1)).toMatchObject({ seat: 3, text: "M3 raises to 300" });
    s = reduce(s, {
      type: "message",
      message: { type: "decision", seq: 4, runId: "r1", decision: { seat: 3, modelId: "m/3", handNo: 1, street: "preflop", source: "model", latencyMs: 1830, attempts: 1, promptTokens: 500, completionTokens: 60, costUsd: 0.00012, costKind: "reported", errorClass: null } },
      now: 3,
    });
    expect(s.log.at(-1)!.meta).toEqual(["1.8 s", "$0.00012"]);
    expect(s.telemetry[3]).toEqual({ lastLatencyMs: 1830, lastCostUsd: 0.00012, lastSource: "model" });
  });

  it("marks fallback actions as warnings", () => {
    let s = reduce(initialState, { type: "message", message: snapshot(1), now: 0 });
    s = reduce(s, { type: "message", message: event(2, { type: "ActionTaken", seat: 4, action: "fold", chipsAdded: 0, streetBet: 0, allIn: false, stackAfter: 10_000, source: "fallback_timeout" }), now: 1 });
    expect(s.log.at(-1)).toMatchObject({ tone: "warn", meta: ["timeout fallback"] });
  });
});

describe("AnimationQueue", () => {
  function manualTimers() {
    const pending: { fn: () => void; ms: number }[] = [];
    const timers: Timers = { set: (fn, ms) => (pending.push({ fn, ms }), pending.length - 1), clear: () => undefined };
    return { timers, runNext: () => pending.shift()?.fn() };
  }

  it("plays each event, then commits exactly the server's view, in order", () => {
    const { timers, runNext } = manualTimers();
    const played: string[] = [];
    const committed: number[] = [];
    const q = new AnimationQueue({ onPlay: (cue) => played.push(cue.event.type), onCommit: (v) => void (v && committed.push(v.stateVersion)), timers });
    q.reset(view(1, 1));
    q.push({ type: "ActionTaken", seat: 1, action: "call", chipsAdded: 100, streetBet: 100, allIn: false, stackAfter: 9_900, source: "model" }, view(1, 2), 2);
    q.push(turn(2), view(1, 3), 3); // instant cue, queued behind the animation
    expect(played).toEqual(["ActionTaken"]);
    expect(committed).toEqual([1]); // the call's view waits for its animation
    runNext();
    expect(committed).toEqual([1, 2, 3]);
    expect(q.displayed?.stateVersion).toBe(3);
  });

  it("keeps the displayed view through a transition's earlier events and commits the view its last event carries", () => {
    const { timers, runNext } = manualTimers();
    const committed: number[] = [];
    const q = new AnimationQueue({ onPlay: () => undefined, onCommit: (v) => void (v && committed.push(v.stateVersion)), timers });
    q.reset(view(1, 1));
    // An all-in runout: three streets and the showdown arrive without views; the hand end carries the final one.
    q.push({ type: "StreetDealt", street: "flop", cards: ["2c", "7d", "Kh"], board: ["2c", "7d", "Kh"] }, null, 2);
    q.push({ type: "StreetDealt", street: "turn", cards: ["9s"], board: ["2c", "7d", "Kh", "9s"] }, null, 3);
    q.push({ type: "Showdown", hands: [{ seat: 1, cards: ["As", "Ad"] }] }, null, 4);
    q.push({ type: "HandEnded", handId: "h1", winners: [{ seat: 1, amount: 400, handRank: "Pair", bestHand: null }], net: [], stacks: [], seed: "s" }, view(1, 5), 5);
    for (let i = 0; i < 4; i++) {
      expect(q.displayed?.stateVersion).toBe(1); // nothing ahead of the server's view is shown
      runNext();
    }
    expect(committed).toEqual([1, 5]);
    expect(q.displayed?.stateVersion).toBe(5);
  });

  it("skips the animation of anything received too long ago, keeping the table near live", () => {
    const { timers, runNext } = manualTimers();
    let now = 0;
    const played: number[] = [];
    const committed: number[] = [];
    const q = new AnimationQueue({ onPlay: (cue) => played.push(cue.seq), onCommit: (v) => void (v && committed.push(v.stateVersion)), timers, now: () => now, maxLagMs: 1_000 });
    q.reset(view(1, 0));
    const call: PublicEvent = { type: "ActionTaken", seat: 1, action: "call", chipsAdded: 100, streetBet: 100, allIn: false, stackAfter: 9_900, source: "model" };
    q.push(call, view(1, 1), 1); // plays at once
    q.push(call, view(1, 2), 2);
    now = 5_000; // the first animation ends late (a slow device): cue 2 is stale by then
    runNext();
    expect(played).toEqual([1]);
    expect(committed.at(-1)).toBe(2);
  });

  it("fast-forwards a backlog and on demand, never dropping the final view", () => {
    const { timers } = manualTimers();
    const committed: number[] = [];
    const q = new AnimationQueue({ onPlay: () => undefined, onCommit: (v) => void (v && committed.push(v.stateVersion)), timers, maxBacklog: 3 });
    q.reset(view(1, 0));
    const call: PublicEvent = { type: "ActionTaken", seat: 1, action: "call", chipsAdded: 100, streetBet: 100, allIn: false, stackAfter: 9_900, source: "model" };
    for (let i = 1; i <= 10; i++) q.push(call, view(1, i), i);
    q.fastForward();
    expect(committed.at(-1)).toBe(10);
    expect(q.backlog).toBe(0);
    expect(q.stats.skipped).toBeGreaterThan(0);
  });
});
