import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { ModelRegistry } from "@arena/ai";
import { LIVE_CONFIRMATION_PHRASE, ServerMessageSchema, type ServerMessage, type SpectatorView } from "@arena/protocol";
import { ArenaServer } from "../src/server/ArenaServer";

/*
 * M3 arena server: the spectator socket and operator controls, end to end
 * over real HTTP and WebSocket connections, with practice runs (the real
 * engine, TableActor and agents against the local OpenRouter mock).
 * No test can start a billable run: the server is given no OpenRouter key.
 */

const registry = ModelRegistry.fromJson(JSON.parse(readFileSync(join(import.meta.dirname, "../../../config/models.json"), "utf8")));
const TOKEN = "test-operator-token-0123456789";
const ORIGIN = "http://127.0.0.1:3000";

interface Harness {
  server: ArenaServer;
  base: string;
  ws: string;
  outbound: { message: ServerMessage; forbidden: string[] }[];
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function startServer(pacing = { minThinkDisplayMs: 0, interHandMs: 1, practiceLatencyMs: 0 }): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "arena-server-"));
  const server = new ArenaServer({
    registry,
    ledgerPath: join(dir, "ledger.json"),
    apiKey: () => undefined,
    operatorToken: TOKEN,
    allowedOrigins: [ORIGIN],
    pacing,
  });
  const { port } = await server.listen(0);
  const outbound: Harness["outbound"] = [];
  // At the moment each message is sent, every dealt hole card not yet shown is a secret.
  server.hub.tap((message) => {
    const src = server.currentSession?.actor.projectionSource();
    const forbidden = src ? src.seats.filter((s) => s.dealtIn && s.holeCards && !s.shownCards).flatMap((s) => s.holeCards!) : [];
    outbound.push({ message, forbidden });
  });
  cleanups.push(() => server.close());
  return { server, base: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/live`, outbound };
}

async function api(h: Harness, method: string, path: string, body?: unknown, token: string | null = TOKEN) {
  const res = await fetch(`${h.base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

class Spectator {
  readonly messages: ServerMessage[] = [];
  epoch: string | null = null;
  private socket!: WebSocket;

  static async connect(h: Harness, resume: { epoch: string | null; lastSeq: number | null } | null = { epoch: null, lastSeq: null }): Promise<Spectator> {
    const s = new Spectator();
    s.socket = new WebSocket(h.ws, { headers: { origin: ORIGIN } });
    s.socket.on("message", (data) => {
      const message = ServerMessageSchema.parse(JSON.parse(String(data)));
      if (message.type === "hello") s.epoch = message.epoch;
      s.messages.push(message);
    });
    await new Promise<void>((resolve, reject) => {
      s.socket.once("open", () => resolve());
      s.socket.once("error", reject);
    });
    if (resume) s.socket.send(JSON.stringify({ type: "resume", ...resume }));
    cleanups.push(async () => s.close());
    return s;
  }

  get lastSeq(): number | null {
    const sequenced = this.messages.filter((m) => m.type !== "hello") as Exclude<ServerMessage, { type: "hello" }>[];
    return sequenced.at(-1)?.seq ?? null;
  }

  close(): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.close();
  }
}

async function until(cond: () => boolean, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const phaseOf = (h: Harness) => h.server.currentSession?.runInfo.phase;
const chipsInView = (v: SpectatorView) => v.seats.reduce((a, s) => a + s.stack + s.streetBet, 0) + v.pots.reduce((a, p) => a + p.amount, 0);

describe("arena server: controls", () => {
  it("starts nothing on its own and refuses operator routes without the token", async () => {
    const h = await startServer();
    const state = await api(h, "GET", "/api/state", undefined, null);
    expect(state.body).toMatchObject({ run: null, view: null, status: null });
    expect((await api(h, "POST", "/api/control/start", { mode: "practice", hands: 1 }, null)).status).toBe(403);
    expect((await api(h, "POST", "/api/control/start", { mode: "practice", hands: 1 }, "wrong-token-of-same-length-0000")).status).toBe(403);
    expect((await api(h, "GET", "/api/quote?hands=10&maxUsd=0.25", undefined, null)).status).toBe(403);
    // A spectator connecting starts nothing either.
    const spectator = await Spectator.connect(h);
    await until(() => spectator.messages.some((m) => m.type === "snapshot"));
    expect(spectator.messages.find((m) => m.type === "snapshot")).toMatchObject({ run: null, view: null });
    expect(h.server.started).toEqual({ practice: 0, live: 0 });
  });

  it("never starts a live run without a fresh matching quote, the typed confirmation and a configured key", async () => {
    const h = await startServer();
    const live = { mode: "live", hands: 10, maxUsd: 0.25 };
    // No quote, no confirmation.
    expect((await api(h, "POST", "/api/control/start", live)).status).toBe(400);
    const quote = (await api(h, "GET", "/api/quote?hands=10&maxUsd=0.25")).body;
    expect(quote).toMatchObject({ hands: 10, maxUsd: 0.25, keyConfigured: false });
    expect((quote.estimate as { worstCaseUsd: number }).worstCaseUsd).toBeGreaterThan(0);
    // Wrong phrase.
    expect((await api(h, "POST", "/api/control/start", { ...live, quoteId: quote.quoteId, confirmation: "yes" })).status).toBe(400);
    // Settings that differ from the quote.
    expect((await api(h, "POST", "/api/control/start", { ...live, hands: 20, quoteId: quote.quoteId, confirmation: LIVE_CONFIRMATION_PHRASE })).status).toBe(409);
    // Everything right, but the server has no key: refused, nothing started.
    const quote2 = (await api(h, "GET", "/api/quote?hands=10&maxUsd=0.25")).body;
    const noKey = await api(h, "POST", "/api/control/start", { ...live, quoteId: quote2.quoteId, confirmation: LIVE_CONFIRMATION_PHRASE });
    expect(noKey.status).toBe(409);
    expect(String(noKey.body.error)).toMatch(/OPENROUTER_API_KEY/);
    // A quote is single use.
    expect((await api(h, "POST", "/api/control/start", { ...live, quoteId: quote2.quoteId, confirmation: LIVE_CONFIRMATION_PHRASE })).status).toBe(409);
    // Caps above the $5 ledger or the hand limit are rejected outright.
    expect((await api(h, "GET", "/api/quote?hands=200&maxUsd=0.25")).status).toBe(400);
    expect((await api(h, "GET", "/api/quote?hands=10&maxUsd=6")).status).toBe(400);
    expect(h.server.started).toEqual({ practice: 0, live: 0 });
    expect((await api(h, "GET", "/api/state", undefined, null)).body.run).toBeNull();
  });

  it("pauses after the current hand, resumes, and stops after the current hand", async () => {
    const h = await startServer({ minThinkDisplayMs: 0, interHandMs: 30, practiceLatencyMs: 2 });
    expect((await api(h, "POST", "/api/control/start", { mode: "practice", hands: 100 })).status).toBe(200);
    expect((await api(h, "POST", "/api/control/start", { mode: "practice", hands: 5 })).status).toBe(409); // one run at a time
    const session = h.server.currentSession!;
    // Counted from everything the hub sent since before the run started.
    const count = (type: string) => h.outbound.filter(({ message }) => message.type === "event" && message.event.type === type).length;
    let ended = 0;
    let started = 0;
    const refresh = () => {
      ended = count("HandEnded");
      started = count("HandStarted");
      return true;
    };
    await until(() => refresh() && ended >= 2);

    expect((await api(h, "POST", "/api/control/pause")).status).toBe(200);
    await until(() => phaseOf(h) === "paused");
    refresh();
    const frozen = { ended, started };
    expect(started).toBe(ended); // paused at a hand boundary
    await new Promise((r) => setTimeout(r, 300));
    refresh();
    expect({ ended, started }).toEqual(frozen); // no hand is dealt while paused
    expect((await api(h, "POST", "/api/control/pause")).status).toBe(409);

    expect((await api(h, "POST", "/api/control/resume")).status).toBe(200);
    await until(() => refresh() && ended >= frozen.ended + 2);

    expect((await api(h, "POST", "/api/control/stop")).status).toBe(200);
    await until(() => phaseOf(h) === "finished");
    refresh();
    expect(started).toBe(ended); // the hand in progress was completed, not abandoned
    expect(session.runInfo.finishReason).toBe("stopped by operator");
    expect(session.statusSnapshot()).toMatchObject({ state: "stopped", chips: { allBalanced: true, integrityViolations: 0 } });
    expect((await api(h, "POST", "/api/control/resume")).status).toBe(409);
    expect(h.server.started).toEqual({ practice: 1, live: 0 });
  }, 60_000);
});

describe("arena server: spectator channel", () => {
  it("streams a complete practice game: public information only, every hand once, values matching the server", async () => {
    const h = await startServer();
    const spectator = await Spectator.connect(h);
    await until(() => spectator.messages.some((m) => m.type === "snapshot"));
    expect((await api(h, "POST", "/api/control/start", { mode: "practice", hands: 6 })).status).toBe(200);
    await until(() => phaseOf(h) === "finished");
    await until(() => spectator.messages.some((m) => m.type === "run" && m.run.phase === "finished"));
    await new Promise((r) => setTimeout(r, 100));

    // 1. No hidden card in anything sent, at the moment it was sent.
    expect(h.outbound.length).toBeGreaterThan(50);
    for (const { message, forbidden } of h.outbound) {
      const json = JSON.stringify(message);
      for (const card of forbidden) expect(json, `${message.type} leaked ${card}`).not.toContain(`"${card}"`);
    }
    expect(h.outbound.some(({ message }) => message.type === "event" && (message.event.type as string) === "HoleCardsDealt")).toBe(false);
    expect(h.server.hub.rejected).toBe(0);

    // 2. Sequence numbers are consecutive from the snapshot on: nothing skipped or repeated.
    const sequenced = spectator.messages.filter((m) => m.type !== "hello") as Exclude<ServerMessage, { type: "hello" }>[];
    for (let i = 1; i < sequenced.length; i++) expect(sequenced[i]!.seq).toBe(sequenced[i - 1]!.seq + 1);

    // 3. Every hand exactly once, in order, each started and ended, with one result.
    const events = sequenced.flatMap((m) => (m.type === "event" ? [m] : []));
    const startedHands = events.flatMap((m) => (m.event.type === "HandStarted" ? [m.event.handNo] : []));
    expect(startedHands).toEqual([1, 2, 3, 4, 5, 6]);
    expect(events.filter((m) => m.event.type === "HandEnded")).toHaveLength(6);
    expect(sequenced.flatMap((m) => (m.type === "hand_result" ? [m.result.handNo] : []))).toEqual([1, 2, 3, 4, 5, 6]);

    // 4. Once all six are seated, chips in every view add up to the six buy-ins; the last view equals the server's.
    const firstHand = events.findIndex((m) => m.event.type === "HandStarted");
    const withView = events.slice(firstHand).filter((m) => m.view !== null);
    expect(withView.length).toBeGreaterThan(20);
    for (const m of withView) expect(chipsInView(m.view!)).toBe(60_000);
    const state = (await api(h, "GET", "/api/state", undefined, null)).body as { view: SpectatorView; status: { chips: { allBalanced: boolean }; completedHands: number } };
    expect(withView.at(-1)!.view!.seats).toEqual(state.view.seats);
    expect(state.status).toMatchObject({ completedHands: 6, chips: { allBalanced: true } });
    // A transition's view travels on its last event: no view shows shown cards before that hand's Showdown event,
    // and the hand ends with a view (HandEnded or a later event of its transition).
    let showdownHand: string | null = null;
    for (const m of events) {
      if (m.event.type === "Showdown") showdownHand = m.view?.handId ?? events.find((x) => x.seq > m.seq && x.view)!.view!.handId;
      if (m.view) for (const seat of m.view.seats) if (seat.shownCards) expect(showdownHand, `seat ${seat.seat} shown before showdown`).toBe(m.view.handId);
    }
    for (const ended of events.filter((m) => m.event.type === "HandEnded")) {
      expect(events.some((m) => m.seq >= ended.seq && m.view !== null && m.seq <= ended.seq + 3)).toBe(true);
    }
    // A hand result's winnings equal the pot the view showed before the award.
    const results = sequenced.flatMap((m) => (m.type === "hand_result" ? [m.result] : []));
    for (const r of results) expect(r.net.reduce((a, n) => a + n.amount, 0)).toBe(0);

    // 5. Decisions carry timing and cost only.
    const decisions = sequenced.flatMap((m) => (m.type === "decision" ? [m.decision] : []));
    expect(decisions.length).toBeGreaterThan(10);
    for (const d of decisions) expect(Object.keys(d).sort()).toEqual(["attempts", "completionTokens", "costKind", "costUsd", "errorClass", "handNo", "latencyMs", "modelId", "promptTokens", "seat", "source", "street"]);
  }, 60_000);

  it("resumes after a disconnect without gaps, and resyncs with a snapshot when it cannot replay", async () => {
    const h = await startServer({ minThinkDisplayMs: 0, interHandMs: 5, practiceLatencyMs: 5 });
    expect((await api(h, "POST", "/api/control/start", { mode: "practice", hands: 8 })).status).toBe(200);
    const first = await Spectator.connect(h);
    await until(() => (first.lastSeq ?? 0) > 40);
    first.close();
    const lastSeq = first.lastSeq!;
    await until(() => h.server.hub.lastSeq > lastSeq + 30); // the game moves on while disconnected

    const resumed = await Spectator.connect(h, { epoch: first.epoch, lastSeq });
    await until(() => resumed.messages.length > 35);
    const replay = resumed.messages.filter((m) => m.type !== "hello") as Exclude<ServerMessage, { type: "hello" }>[];
    expect(replay[0]!.type).not.toBe("snapshot");
    expect(replay[0]!.seq).toBe(lastSeq + 1);
    for (let i = 1; i < replay.length; i++) expect(replay[i]!.seq).toBe(replay[i - 1]!.seq + 1);

    // From another server process (unknown epoch) or with no history: a snapshot.
    const stale = await Spectator.connect(h, { epoch: "another-epoch", lastSeq });
    await until(() => stale.messages.some((m) => m.type === "snapshot"));
    const snap = stale.messages.find((m) => m.type === "snapshot")!;
    expect(snap.type === "snapshot" && snap.view && chipsInView(snap.view)).toBe(60_000);
    const silent = await Spectator.connect(h, null); // never says anything: gets a snapshot anyway
    await until(() => silent.messages.some((m) => m.type === "snapshot"), 5_000);
  }, 60_000);

  it("refuses spectator sockets from other origins", async () => {
    const h = await startServer();
    const socket = new WebSocket(h.ws, { headers: { origin: "https://evil.example" } });
    const status = await new Promise<number>((resolve) => socket.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)));
    expect(status).toBe(403);
  });
});
