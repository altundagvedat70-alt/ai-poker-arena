import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { ModelRegistry } from "@arena/ai";
import { createTestDatabase, testDatabaseAvailable } from "@arena/db/testing";
import { ReviewRunSchema, ServerMessageSchema, type ServerMessage } from "@arena/protocol";
import { ArenaServer, type ArenaServerOptions } from "../src/server/ArenaServer";
import { hashPassphrase } from "../src/server/players";

/*
 * Owner insight: while the owner only watches, every seat's hole cards and each AI
 * decision's rationale and reasoning reach the owner's connection, and nothing else
 * (spectator broadcasts, guests, the agents). Once the owner holds or requests a seat
 * in a game, it is off for the rest of that game. Finished games can be reviewed in
 * full; the game in progress cannot. Practice only (mock provider).
 */

const ROOT = join(import.meta.dirname, "../../..");
const registry = ModelRegistry.fromJson(JSON.parse(readFileSync(join(ROOT, "config/models.json"), "utf8")));
const TOKEN = "insight-test-token-0123456789abcdef";
const ORIGIN = "https://poker.example.test";
const PASS = "a long owner passphrase for tests";
const HASH = hashPassphrase(PASS);
const dbAvailable = await testDatabaseAvailable();

type You = Extract<ServerMessage, { type: "you" }>;
type Insight = Extract<ServerMessage, { type: "insight" }>["insights"][number];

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

async function arena(opts: Partial<ArenaServerOptions> & { mode?: "owner" | "open" } = {}) {
  const server = new ArenaServer({
    registry,
    ledgerPath: join(mkdtempSync(join(tmpdir(), "arena-")), "ledger.json"),
    apiKey: () => undefined,
    operatorToken: TOKEN,
    allowedOrigins: [ORIGIN],
    pacing: { minThinkDisplayMs: 0, interHandMs: 30, practiceLatencyMs: 5 },
    humans: { maxHumans: 1, actionMs: 4_000, disconnectGraceMs: 60_000 },
    access: opts.mode === "open" ? { mode: "open" } : { mode: "owner", ownerPassphraseHash: HASH, ownerName: "Owner" },
    ...opts,
  });
  const { port } = await server.listen(0);
  cleanups.push(() => server.close());
  // Everything the spectator hub broadcasts (what any watcher could receive).
  const broadcast: string[] = [];
  server.hub.tap((m) => broadcast.push(JSON.stringify(m)));
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}` }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const start = (hands: number) => call("POST", "/api/control/start", { mode: "practice", hands });
  return { server, port, call, start, broadcast };
}

async function connect(a: Awaited<ReturnType<typeof arena>>, who: "owner" | "guest") {
  const login = who === "owner" ? await a.call("POST", "/api/internal/owner-login", { passphrase: PASS, client: "198.51.100.9" }) : await a.call("POST", "/api/internal/players", { displayName: "Guest" });
  expect(login.status).toBe(200);
  const ticket = (await a.call("POST", "/api/internal/ticket", { token: login.body.token })).body.ticket as string;
  const messages: ServerMessage[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${a.port}/live`, { headers: { origin: ORIGIN } });
  cleanups.push(() => ws.close());
  ws.on("message", (d) => messages.push(ServerMessageSchema.parse(JSON.parse(String(d)))));
  await new Promise<void>((r) => ws.once("open", () => r()));
  ws.send(JSON.stringify({ type: "auth", ticket }));
  ws.send(JSON.stringify({ type: "resume", epoch: null, lastSeq: null }));
  const you = () => messages.filter((m): m is You => m.type === "you").at(-1);
  const insights = () => messages.flatMap((m) => (m.type === "insight" ? m.insights : [])) as Insight[];
  await until(() => you() !== undefined);
  return { ws, messages, you, insights, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

describe("owner insight while watching", () => {
  it("the watching owner sees every seat's cards and each decision's rationale and reasoning; broadcasts never carry them", async () => {
    const a = await arena();
    const owner = await connect(a, "owner");
    expect((await a.start(4)).status).toBe(200);
    const actor = () => a.server.currentSession!.actor;
    await until(() => owner.you()?.reveal?.seats.length === 6);
    const reveal = owner.you()!.reveal!;
    const src = actor().projectionSource();
    if (reveal.handId === src.handId) for (const s of reveal.seats) expect(s.cards).toEqual(src.seats[s.seat]!.holeCards);
    expect(owner.you()!.revealOff).toBeNull();
    await until(() => owner.insights().length >= 6);
    const i = owner.insights()[0]!;
    expect(i.rationale).toMatch(/^Practice stand-in/);
    const withReasoning = owner.insights().find((x) => registry.get(x.modelId).reasoning.supported)!;
    expect(withReasoning.reasoning).toMatch(/Practice stand-in: no model was called/);
    expect(i.label).toBe(registry.defaultSeats()[i.seat]!.label);
    // No duplicates: each decision once.
    const keys = owner.insights().map((x) => `${x.handId}|${x.seat}|${x.street}|${x.latencyMs}|${x.action}`);
    expect(new Set(keys).size).toBe(keys.length);
    // The spectator stream (everyone) never carries reveal, rationale or reasoning.
    await until(() => a.server.currentSession!.finished, 60_000);
    const all = a.broadcast.join("\n");
    expect(all).not.toContain("Practice stand-in");
    expect(all).not.toContain("reveal");
    expect(all).not.toContain("insight");
  }, 90_000);

  it("is off once the owner takes a seat in a game (for the rest of that game), and back for the next game", async () => {
    const a = await arena();
    const owner = await connect(a, "owner");
    expect((await a.start(30)).status).toBe(200);
    await until(() => (owner.you()?.reveal?.seats.length ?? 0) > 0);
    owner.send({ type: "take_seat", seat: 2 });
    await until(() => owner.you()?.revealOff !== null && owner.you()?.revealOff !== undefined);
    expect(owner.you()!.reveal).toBeNull();
    expect(owner.you()!.revealOff).toMatch(/you took a seat in this game/);
    const before = owner.insights().length;
    // Play a little (check/fold), then leave: still off for this game.
    const answered = new Set<string>();
    const tick = setInterval(() => {
      const y = owner.you();
      if (!y?.turn || answered.has(y.turn.turnId) || !y.view?.you.legal) return;
      answered.add(y.turn.turnId);
      owner.send({ type: "act", turnId: y.turn.turnId, actionId: `a-${y.turn.turnId}`, intent: y.view.you.legal.canCheck ? { kind: "check" } : { kind: "fold" } });
    }, 5);
    cleanups.push(() => clearInterval(tick));
    await until(() => owner.you()?.seat === 2, 60_000);
    owner.send({ type: "leave", mode: "now" });
    await until(() => owner.you()?.seat === null && owner.you()?.pendingSeat === null, 60_000);
    await new Promise((r) => setTimeout(r, 300));
    expect(owner.you()!.reveal).toBeNull();
    expect(owner.insights().length).toBe(before); // nothing more this game
    // Stop; the next game reveals again.
    expect((await a.call("POST", "/api/control/stop")).status).toBe(200);
    await until(() => a.server.currentSession!.finished, 60_000);
    expect((await a.start(2)).status).toBe(200);
    await until(() => (owner.you()?.reveal?.seats.length ?? 0) > 0, 30_000);
    expect(owner.you()!.revealOff).toBeNull();
  }, 120_000);

  it("guests (open mode) never receive reveal or insight", async () => {
    const a = await arena({ mode: "open" });
    const guest = await connect(a, "guest");
    expect((await a.start(2)).status).toBe(200);
    await until(() => a.server.currentSession!.finished, 60_000);
    expect(guest.messages.some((m) => m.type === "insight")).toBe(false);
    for (const m of guest.messages) if (m.type === "you") expect(m).not.toHaveProperty("reveal");
  }, 60_000);
});

describe.skipIf(!dbAvailable)("owner review of finished games (Postgres)", () => {
  it("lists finished games, refuses the game in progress, and shows every card, action, reasoning and stats", async () => {
    const dbh = await createTestDatabase();
    cleanups.push(() => dbh.drop());
    const a = await arena({ db: dbh.db });
    expect((await a.start(3)).status).toBe(200);
    const runId = a.server.currentSession!.runInfo.runId;
    // In progress: not listed, not reviewable.
    expect(((await a.call("GET", "/api/review")).body.runs as unknown[]).length).toBe(0);
    expect((await a.call("GET", `/api/review/${runId}`)).status).toBe(409);
    await until(() => a.server.currentSession!.finished, 60_000);
    await new Promise((r) => setTimeout(r, 300)); // recorder writes settle
    const list = (await a.call("GET", "/api/review")).body.runs as { runId: string; hands: number; decisions: number; costUsd: number }[];
    expect(list[0]).toMatchObject({ runId, hands: 3, costUsd: 0 });
    expect(list[0]!.decisions).toBeGreaterThan(0);
    const r = await a.call("GET", `/api/review/${runId}`);
    expect(r.status).toBe(200);
    const review = ReviewRunSchema.parse(r.body);
    expect(review.hands).toHaveLength(3);
    for (const h of review.hands) {
      expect(h.seats).toHaveLength(6);
      for (const s of h.seats) expect(s.cards).toHaveLength(2); // every hole card, shown down or not
      expect(h.seats.reduce((x, s) => x + s.net, 0)).toBe(0);
      const ai = h.actions.filter((x) => x.source === "model");
      expect(ai.length).toBeGreaterThan(0);
      for (const x of ai) {
        expect(x.decision?.rationale).toMatch(/^Practice stand-in/);
        // Reasoning text exists only for models that reason (not Llama 4 Maverick).
        const reasons = registry.get(h.seats.find((s) => s.seat === x.seat)!.modelId!).reasoning.supported;
        if (reasons) expect(String(x.decision?.reasoning)).toMatch(/no model was called/);
        else expect(x.decision?.reasoning).toBeNull();
      }
    }
    expect(review.players).toHaveLength(6);
    expect(review.players.reduce((x, p) => x + p.net, 0)).toBe(0);
    for (const p of review.players) {
      expect(p.hands).toBe(3);
      expect(p.decisions).toBeGreaterThan(0);
      expect(p.costUsd).toBe(0); // practice is free
    }
    expect((await a.call("GET", "/api/review/live-123456789")).status).toBe(404);
    expect((await a.call("GET", "/api/review/..%2Fetc")).status).toBe(400);
    // Operator token required.
    expect((await fetch(`http://127.0.0.1:${a.port}/api/review`)).status).toBe(403);
  }, 90_000);
});
