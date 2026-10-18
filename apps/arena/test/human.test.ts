import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { eq } from "drizzle-orm";
import { ModelRegistry } from "@arena/ai";
import { schema } from "@arena/db";
import { createTestDatabase, testDatabaseAvailable } from "@arena/db/testing";
import { ServerMessageSchema, type ServerMessage } from "@arena/protocol";
import { ArenaServer } from "../src/server/ArenaServer";

/*
 * M4: human players against simulated AI (practice mode; no key, no paid calls).
 * Real HTTP and WebSocket connections to an in-process arena server.
 */

const ROOT = join(import.meta.dirname, "../../..");
const registry = ModelRegistry.fromJson(JSON.parse(readFileSync(join(ROOT, "config/models.json"), "utf8")));
const TOKEN = "human-test-token-0123456789abcdef";
const ORIGIN = "http://127.0.0.1:3000";
const dbAvailable = await testDatabaseAvailable();

type You = Extract<ServerMessage, { type: "you" }>;
type Result = Extract<ServerMessage, { type: "command_result" }>;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean | Promise<boolean>, ms = 30_000, step = 10): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, step));
  }
}

async function startArena(opts: { db?: ConstructorParameters<typeof ArenaServer>[0]["db"]; sessionTtlMs?: number; actionMs?: number; graceMs?: number; hands?: number; latencyMs?: number } = {}) {
  const server = new ArenaServer({
    registry,
    ledgerPath: join(mkdtempSync(join(tmpdir(), "arena-")), "ledger.json"),
    apiKey: () => undefined,
    operatorToken: TOKEN,
    allowedOrigins: [ORIGIN],
    pacing: { minThinkDisplayMs: 0, interHandMs: 30, practiceLatencyMs: opts.latencyMs ?? 5 },
    humans: { maxHumans: 1, actionMs: opts.actionMs ?? 4_000, disconnectGraceMs: opts.graceMs ?? 60_000, ...(opts.sessionTtlMs ? { sessionTtlMs: opts.sessionTtlMs } : {}) },
    ...(opts.db ? { db: opts.db } : {}),
  });
  const { port } = await server.listen(0);
  const base = `http://127.0.0.1:${port}`;
  // Every spectator message, with the hole cards that were secret at the moment it was sent.
  const outbound: { message: ServerMessage; secret: string[] }[] = [];
  server.hub.tap((message) => {
    const src = server.currentSession?.actor.projectionSource();
    outbound.push({ message, secret: src ? src.seats.filter((s) => s.dealtIn && s.holeCards && !s.shownCards).flatMap((s) => s.holeCards!) : [] });
  });
  cleanups.push(() => server.close());
  const internal = async (path: string, body: unknown) => {
    const res = await fetch(`${base}/api/internal/${path}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, string> };
  };
  const start = async (hands = opts.hands ?? 60) => {
    const res = await fetch(`${base}/api/control/start`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ mode: "practice", hands }) });
    expect(res.status).toBe(200);
  };
  return { server, base, port, outbound, internal, start };
}

class Client {
  readonly messages: ServerMessage[] = [];
  closed: { code: number } | null = null;
  private ws!: WebSocket;
  static async open(port: number, ticket: string | null): Promise<Client> {
    const c = new Client();
    c.ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { origin: ORIGIN } });
    c.ws.on("message", (d) => c.messages.push(ServerMessageSchema.parse(JSON.parse(String(d)))));
    c.ws.on("close", (code) => (c.closed = { code }));
    await new Promise<void>((resolve, reject) => {
      c.ws.once("open", () => resolve());
      c.ws.once("error", reject);
    });
    if (ticket) c.send({ type: "auth", ticket });
    c.send({ type: "resume", epoch: null, lastSeq: null });
    cleanups.push(() => c.close());
    return c;
  }
  send(m: unknown) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }
  close() {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close();
  }
  get you(): You | undefined {
    return this.messages.filter((m): m is You => m.type === "you").at(-1);
  }
  results(command: string): Result[] {
    return this.messages.filter((m): m is Result => m.type === "command_result" && m.command === command);
  }
  async command(m: { type: string } & Record<string, unknown>): Promise<Result> {
    const before = this.results(m.type).length;
    this.send(m);
    await until(() => this.results(m.type).length > before, 5_000);
    return this.results(m.type).at(-1)!;
  }
}

async function player(a: Awaited<ReturnType<typeof startArena>>, name: string) {
  const signed = await a.internal("players", { displayName: name });
  expect(signed.status).toBe(200);
  const ticket = (await a.internal("ticket", { token: signed.body.token })).body.ticket!;
  const c = await Client.open(a.port, ticket);
  await until(() => c.you !== undefined);
  return { client: c, token: signed.body.token!, name };
}

/** Plays every turn of the human with a simple legal policy until stopped. */
function autoplay(c: Client, policy: (you: You) => Record<string, unknown> = passive): () => void {
  let stopped = false;
  const answered = new Set<string>();
  const tick = setInterval(() => {
    const you = c.you;
    if (stopped || !you?.turn || answered.has(you.turn.turnId) || !you.view?.you.legal) return;
    answered.add(you.turn.turnId);
    c.send({ type: "act", turnId: you.turn.turnId, actionId: `a-${you.turn.turnId}`, intent: policy(you) });
  }, 5);
  return () => {
    stopped = true;
    clearInterval(tick);
  };
}
const passive = (you: You) => (you.view!.you.legal!.canCheck ? { kind: "check" } : { kind: "call" });

function events(a: Awaited<ReturnType<typeof startArena>>) {
  return a.outbound.flatMap(({ message }) => (message.type === "event" ? [message.event] : []));
}

describe("human players: identity", () => {
  it("binds a connection only with a valid single-use ticket; revocation and expiry end the session", async () => {
    const a = await startArena({ sessionTtlMs: 60_000 });
    // No ticket: a spectator, who cannot play.
    const spectator = await Client.open(a.port, null);
    expect((await spectator.command({ type: "take_seat", seat: 1 })).error).toBe("sign in to play");
    // Bad and reused tickets.
    const bad = await Client.open(a.port, "x".repeat(43));
    await until(() => bad.results("auth").length === 1);
    expect(bad.results("auth")[0]!.ok).toBe(false);
    const signed = await a.internal("players", { displayName: "Ada" });
    const ticket = (await a.internal("ticket", { token: signed.body.token })).body.ticket!;
    const first = await Client.open(a.port, ticket);
    await until(() => first.results("auth").length === 1);
    expect(first.results("auth")[0]!.ok).toBe(true);
    const replay = await Client.open(a.port, ticket);
    await until(() => replay.results("auth").length === 1);
    expect(replay.results("auth")[0]!.ok).toBe(false); // single use
    // Display names are validated; tokens are never accepted without the server token.
    expect((await a.internal("players", { displayName: "<script>" })).status).toBe(400);
    expect((await fetch(`${a.base}/api/internal/players`, { method: "POST", body: JSON.stringify({ displayName: "Eve" }) })).status).toBe(403);
    // Revocation closes the live connection and stops new tickets.
    expect((await a.internal("revoke", { token: signed.body.token })).body.revoked).toBe(true);
    await until(() => first.closed !== null);
    expect(first.messages.some((m) => m.type === "session_ended")).toBe(true);
    expect((await a.internal("ticket", { token: signed.body.token })).status).toBe(401);
    expect((await a.internal("me", { token: signed.body.token })).status).toBe(401);
  });

  it("rejects commands once a session has expired", async () => {
    const a = await startArena({ sessionTtlMs: 300 });
    await a.start();
    const p = await player(a, "Brief");
    await new Promise((r) => setTimeout(r, 400));
    p.client.send({ type: "take_seat", seat: 2 });
    await until(() => p.client.closed !== null, 5_000);
    expect(p.client.messages.some((m) => m.type === "session_ended" && m.reason === "session expired")).toBe(true);
    expect(a.server.currentSession!.actor.humanCount).toBe(0);
  });
});

describe("human players: seats and play", () => {
  it("takes over an AI seat at the hand boundary, plays with private cards, and nobody else ever sees them", async () => {
    const a = await startArena();
    await a.start();
    const actor = () => a.server.currentSession!.actor;
    await until(() => actor().projectionSource().status === "hand_in_progress");
    const p = await player(a, "Grace");
    expect(p.client.you!.canSeat).toBe(true);
    const handBefore = actor().projectionSource().handNo;
    expect((await p.client.command({ type: "take_seat", seat: 2 })).ok).toBe(true);
    await until(() => p.client.you?.pendingSeat === 2);
    // Still the AI's seat until the hand ends.
    expect(actor().projectionSource().seats[2]!.occupant!.kind).toBe("ai");
    const stop = autoplay(p.client);
    cleanups.push(stop);
    await until(() => p.client.you?.seat === 2 && p.client.you.view?.you.holeCards !== null);
    // Events from the hand in which the human took the seat onward.
    const takeover = events(a).map((e) => e.type).lastIndexOf("HandStarted");
    expect(actor().projectionSource().handNo).toBeGreaterThan(handBefore);
    const seated = actor().projectionSource().seats[2]!;
    expect(seated.occupant).toMatchObject({ kind: "human", displayName: "Grace" });
    expect(seated.stack + seated.streetBet).toBe(10_000); // a fresh 10,000 play-chip buy-in

    // The human's private view holds their own cards only.
    const mine = p.client.you!.view!.you.holeCards!;
    const src = actor().projectionSource();
    expect(mine).toEqual(src.seats[2]!.holeCards);
    const json = JSON.stringify(p.client.you);
    for (const s of src.seats) if (s.seat !== 2 && s.dealtIn && s.holeCards && !s.shownCards) for (const c of s.holeCards) expect(json).not.toContain(`"${c}"`);

    // Play a few hands, then check what spectators received.
    const start = actor().projectionSource().handNo;
    await until(() => actor().projectionSource().handNo >= start + 3, 60_000);
    stop();
    for (const { message, secret } of a.outbound) {
      const text = JSON.stringify(message);
      for (const card of secret) expect(text, `${message.type} leaked ${card}`).not.toContain(`"${card}"`);
    }
    // Human actions came from the human (or the timer), never from an agent.
    const humanActs = events(a).slice(takeover).filter((e) => e.type === "ActionTaken" && e.seat === 2 && e.source !== "auto");
    expect(humanActs.length).toBeGreaterThan(0);
    for (const e of humanActs) expect(["human", "human_timeout"]).toContain((e as { source: string }).source);
    expect(actor().chipAudit().balanced).toBe(true);
  }, 90_000);

  it("rejects duplicate claims, a second human, invalid amounts, impersonation, and applies a resent action once", async () => {
    const a = await startArena({ actionMs: 10_000 });
    await a.start();
    const actor = () => a.server.currentSession!.actor;
    const p = await player(a, "Hopper");
    const q = await player(a, "Lovelace");
    expect((await p.client.command({ type: "take_seat", seat: 3 })).ok).toBe(true);
    expect((await p.client.command({ type: "take_seat", seat: 4 })).ok).toBe(false); // the same user twice
    const second = await q.client.command({ type: "take_seat", seat: 4 });
    expect(second.ok).toBe(false);
    expect(second.error).toMatch(/one human/);
    expect((await q.client.command({ type: "take_seat", seat: 3 })).ok).toBe(false);

    // Wait for the human's own turn with a raise available.
    await until(() => Boolean(p.client.you?.turn && p.client.you.view?.you.legal), 60_000);
    let you = p.client.you!;
    const legal = you.view!.you.legal!;
    const turnId = you.turn!.turnId;
    // Another signed-in user cannot act for the seat, even with the right turn id.
    const impersonation = await q.client.command({ type: "act", turnId, actionId: "q-attempt-1", intent: { kind: "fold" } });
    expect(impersonation).toMatchObject({ ok: false, error: "not seated" });
    // Amounts outside the legal range are rejected and the turn stays open.
    const range = legal.raise ?? legal.bet;
    if (range) {
      const kind = legal.raise ? "raise" : "bet";
      const tooSmall = await p.client.command({ type: "act", turnId, actionId: "p-small-001", intent: { kind, amount: Math.max(1, range.min - 1) } });
      expect(tooSmall.ok).toBe(false);
      const tooBig = await p.client.command({ type: "act", turnId, actionId: "p-big-001", intent: { kind, amount: range.max + 1 } });
      expect(tooBig.ok).toBe(false);
      expect(actor().openTurn?.turnId).toBe(turnId);
    }
    // A wrong turn id is rejected.
    expect((await p.client.command({ type: "act", turnId: "stale-turn", actionId: "p-stale-1", intent: { kind: "fold" } })).ok).toBe(false);
    // A legal action, sent twice with the same action id, is applied once.
    const intent = legal.canCheck ? { kind: "check" } : { kind: "call" };
    const countActs = () => events(a).filter((e) => e.type === "ActionTaken" && e.seat === 3 && e.source === "human").length;
    const before = countActs();
    expect((await p.client.command({ type: "act", turnId, actionId: "p-legal-1", intent })).ok).toBe(true);
    expect((await p.client.command({ type: "act", turnId, actionId: "p-legal-1", intent })).ok).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(countActs()).toBe(before + 1);
    // Malformed messages are refused without effect.
    p.client.send({ type: "act", turnId, actionId: "x", intent: { kind: "raise", amount: -5 } });
    await until(() => p.client.results("unknown").length > 0);
    you = p.client.you!;
    expect(actor().chipAudit().balanced).toBe(true);
  }, 90_000);

  it("acts for an idle human when the turn timer runs out", async () => {
    const a = await startArena({ actionMs: 400 });
    await a.start();
    const p = await player(a, "Idle");
    await p.client.command({ type: "take_seat", seat: 1 });
    await until(() => events(a).some((e) => e.type === "ActionTaken" && e.seat === 1 && (e as { source: string }).source === "human_timeout"), 60_000);
  }, 90_000);
});

describe("human players: leaving, sitting out, reconnecting", () => {
  it("Leave Table mid-hand auto check/folds until settlement, then the AI reclaims the seat", async () => {
    const a = await startArena({ actionMs: 20_000 });
    await a.start();
    const actor = () => a.server.currentSession!.actor;
    const p = await player(a, "Leaver");
    await p.client.command({ type: "take_seat", seat: 0 });
    await until(() => p.client.you?.seat === 0 && actor().projectionSource().seats[0]!.dealtIn, 60_000);
    const hand = actor().projectionSource().handId;
    expect((await p.client.command({ type: "leave", mode: "now" })).ok).toBe(true);
    // Still seated (status leaving) until the hand settles.
    if (actor().projectionSource().handId === hand) expect(actor().projectionSource().seats[0]!.occupant!.kind).toBe("human");
    await until(() => actor().projectionSource().handId !== hand, 60_000);
    await until(() => actor().projectionSource().seats[0]!.occupant?.kind === "ai", 10_000);
    const mine = events(a).filter((e) => e.type === "ActionTaken" && e.seat === 0 && (e as { source: string }).source === "leave_now");
    expect(mine.every((e) => ["check", "fold"].includes((e as { action: string }).action))).toBe(true);
    await until(() => p.client.you?.seat === null && p.client.you.canSeat === true, 5_000);
    expect(actor().chipAudit().balanced).toBe(true);
  }, 90_000);

  it("Leave After This Hand plays the hand out; Sit Out Next Hand skips deals until I'm back", async () => {
    const a = await startArena({ actionMs: 20_000 });
    await a.start();
    const actor = () => a.server.currentSession!.actor;
    const p = await player(a, "Sitter");
    const stop = autoplay(p.client);
    cleanups.push(stop);
    await p.client.command({ type: "take_seat", seat: 5 });
    await until(() => p.client.you?.seat === 5 && actor().projectionSource().seats[5]!.dealtIn, 60_000);

    // Sit out next hand: the following hand starts without seat 5.
    expect((await p.client.command({ type: "sit_out", next: true })).ok).toBe(true);
    const handNo = actor().projectionSource().handNo;
    await until(() => actor().projectionSource().handNo > handNo && actor().projectionSource().status === "hand_in_progress", 60_000);
    const started = events(a).filter((e) => e.type === "HandStarted").at(-1) as { seats: { seat: number }[] };
    expect(started.seats.map((s) => s.seat)).not.toContain(5);
    await until(() => p.client.you?.seatPhase === "sitting_out", 5_000);
    // I'm back: dealt in again from a following hand.
    await p.client.command({ type: "sit_in" });
    await until(() => (events(a).filter((e) => e.type === "HandStarted").at(-1) as { seats: { seat: number }[] }).seats.some((s) => s.seat === 5), 60_000);

    // Leave after this hand: keeps playing (own actions), released at the boundary.
    await until(() => actor().projectionSource().seats[5]!.dealtIn, 60_000);
    const hand = actor().projectionSource().handId;
    expect((await p.client.command({ type: "leave", mode: "after_hand" })).ok).toBe(true);
    await until(() => actor().projectionSource().handId !== hand, 60_000);
    await until(() => actor().projectionSource().seats[5]!.occupant?.kind === "ai", 10_000);
    const leaveNow = events(a).filter((e) => e.type === "ActionTaken" && e.seat === 5 && (e as { source: string }).source === "leave_now");
    expect(leaveNow).toEqual([]);
    expect(actor().chipAudit().balanced).toBe(true);
  }, 120_000);

  it("keeps a disconnected human's seat and clock, restores private state on reconnect, sits them out after the grace period", async () => {
    const a = await startArena({ actionMs: 300, graceMs: 800 });
    await a.start();
    const actor = () => a.server.currentSession!.actor;
    const p = await player(a, "Flaky");
    await p.client.command({ type: "take_seat", seat: 4 });
    await until(() => p.client.you?.seat === 4 && p.client.you.view?.you.holeCards !== null, 60_000);
    p.client.close();
    await until(() => actor().projectionSource().seats[4]!.connected === false);
    // Reconnect quickly with a new ticket: the same seat and private cards come back.
    const ticket = (await a.internal("ticket", { token: p.token })).body.ticket!;
    const back = await Client.open(a.port, ticket);
    await until(() => back.you?.seat === 4);
    expect(actor().projectionSource().seats[4]!.connected).toBe(true);
    if (actor().projectionSource().seats[4]!.dealtIn) expect(back.you!.view!.you.holeCards).toEqual(actor().projectionSource().seats[4]!.holeCards);
    // Disconnect for longer than the grace period: timeouts act, then sat out at a boundary.
    back.close();
    await until(() => actor().projectionSource().seats[4]!.status === "sitting_out", 60_000);
    expect(events(a).some((e) => e.type === "ActionTaken" && e.seat === 4 && (e as { source: string }).source === "human_timeout")).toBe(true);
    expect(actor().chipAudit().balanced).toBe(true);
  }, 120_000);

  it("survives a seated human disconnecting and reconnecting after the session has finished (production crash 2026-10-18)", async () => {
    const a = await startArena({ hands: 3 });
    await a.start(3);
    const p = await player(a, "Owner");
    await p.client.command({ type: "take_seat", seat: 1 });
    const stop = autoplay(p.client);
    cleanups.push(stop);
    await until(() => p.client.you?.seat === 1, 60_000);
    await until(() => a.server.currentSession!.finished, 60_000);
    stop();
    // The table is stopped but the session object remains; socket close and a new
    // authenticated connection used to throw "Table is stopped" from an event
    // handler, which crashed the arena process.
    p.client.close();
    await until(() => p.client.closed !== null);
    const ticket = (await a.internal("ticket", { token: p.token })).body.ticket!;
    const back = await Client.open(a.port, ticket);
    await until(() => back.you !== undefined);
    back.close();
    await new Promise((r) => setTimeout(r, 100));
    expect((await fetch(`${a.base}/api/health`)).status).toBe(200);
    // A new session starts normally afterwards.
    await a.start(2);
  }, 120_000);

  it("rotates the button and blinds through the human seat and conserves chips every hand", async () => {
    const a = await startArena({ actionMs: 20_000, latencyMs: 25 });
    await a.start(100);
    const actor = () => a.server.currentSession!.actor;
    const p = await player(a, "Rota");
    const stop = autoplay(p.client);
    cleanups.push(stop);
    await p.client.command({ type: "take_seat", seat: 3 });
    await until(() => p.client.you?.seat === 3, 60_000);
    const from = events(a).filter((e) => e.type === "HandStarted").length;
    await until(() => events(a).filter((e) => e.type === "HandStarted").length >= from + 7, 120_000);
    stop();
    const starts = events(a).filter((e) => e.type === "HandStarted").slice(from) as { buttonSeat: number; smallBlindSeat: number | null; bigBlindSeat: number | null; seats: { seat: number }[] }[];
    // Six seats all dealt in: the button moves one seat clockwise every hand, and the human posts blinds in turn.
    for (let i = 1; i < starts.length; i++) expect(starts[i]!.buttonSeat).toBe((starts[i - 1]!.buttonSeat + 1) % 6);
    expect(starts.some((h) => h.smallBlindSeat === 3)).toBe(true);
    expect(starts.some((h) => h.bigBlindSeat === 3)).toBe(true);
    for (const e of events(a).filter((e) => e.type === "HandEnded")) expect((e as { net: { amount: number }[] }).net.reduce((s, n) => s + n.amount, 0)).toBe(0);
    expect(actor().chipAudit().balanced).toBe(true);
  }, 150_000);
});

describe.skipIf(!dbAvailable)("human players: persistence (Postgres)", () => {
  let dbh: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeAll(async () => {
    dbh = await createTestDatabase();
  });
  afterAll(async () => {
    await dbh?.drop();
  });

  it("stores the human's hands server-side but never serves their unshown cards in history; sessions are hashed", async () => {
    const a = await startArena({ db: dbh.db, actionMs: 20_000 });
    await a.start(8);
    const p = await player(a, "Archivist");
    const stop = autoplay(p.client, (you) => (you.view!.you.legal!.canCheck ? { kind: "check" } : { kind: "fold" }));
    cleanups.push(stop);
    await p.client.command({ type: "take_seat", seat: 1 });
    await until(() => a.server.currentSession!.runInfo.phase === "finished", 120_000);
    stop();
    // The cookie token is not stored, only its hash.
    const sessions = await dbh.db.select().from(schema.playerSessions);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.tokenHash).not.toBe(p.token);
    expect(sessions[0]!.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    // Human hands: recorded (hole cards server-side), history shows only what was shown down.
    const humanRows = await dbh.db
      .select({ handId: schema.handParticipants.handId, cards: schema.handParticipants.holeCards, shown: schema.handParticipants.shown })
      .from(schema.handParticipants)
      .innerJoin(schema.seatSessions, eq(schema.seatSessions.id, schema.handParticipants.seatSessionId))
      .where(eq(schema.seatSessions.occupantKind, "human"));
    expect(humanRows.length).toBeGreaterThan(0);
    for (const row of humanRows) {
      const res = await fetch(`${a.base}/api/hands/${row.handId}`);
      if (res.status !== 200) continue;
      const text = await res.text();
      if (!row.shown) for (const c of row.cards) expect(text, `human's unshown ${c} in history`).not.toContain(`"${c}"`);
      expect(text).toContain("Archivist");
    }
  }, 150_000);
});
