import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ModelRegistry, defaultLineup, resolveLineup } from "@arena/ai";
import { schema } from "@arena/db";
import { createTestDatabase, testDatabaseAvailable } from "@arena/db/testing";
import type { EventEnvelope, HandDetail, HandSummary, ServerMessage } from "@arena/protocol";
import { HandRecorder, replayStoredHand } from "../src";
import { ArenaServer } from "../src/server/ArenaServer";
import { ArenaSession } from "../src/server/ArenaSession";
import { ArenaSocket } from "../../web/src/lib/live/socket";

/*
 * M3.5 persistence and reliability, against a real Postgres (a throwaway
 * database per run): browser-started sessions are recorded by the M1
 * HandRecorder, saved hands are served without private data, writes are
 * idempotent, a killed server recovers on restart, and the session budget
 * stops a run. No OpenRouter request is possible here (no key is given).
 */

const ROOT = join(import.meta.dirname, "../../..");
const registry = ModelRegistry.fromJson(JSON.parse(readFileSync(join(ROOT, "config/models.json"), "utf8")));
const TOKEN = "persistence-test-token-0123456789";
const available = await testDatabaseAvailable();
const { aiDecisions, handEvents, handParticipants, hands, seatSessions } = schema;

async function until(cond: () => boolean | Promise<boolean>, ms = 60_000, step = 50): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, step));
  }
}

describe.skipIf(!available)("persistence and recovery (Postgres)", () => {
  let dbh: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeAll(async () => {
    dbh = await createTestDatabase();
  });
  afterAll(async () => {
    await dbh?.drop();
  });

  it("records a browser-started run; serves saved hands without private data; writes are idempotent", async () => {
    const server = new ArenaServer({
      registry,
      ledgerPath: join(mkdtempSync(join(tmpdir(), "arena-")), "ledger.json"),
      apiKey: () => undefined,
      operatorToken: TOKEN,
      allowedOrigins: [],
      pacing: { minThinkDisplayMs: 0, interHandMs: 60, practiceLatencyMs: 15 },
      db: dbh.db,
      recovery: { voidedHands: 0, closedSessions: 0 },
    });
    const { port } = await server.listen(0);
    const base = `http://127.0.0.1:${port}`;
    const decisions: number[] = [];
    server.hub.tap((m) => void (m.type === "decision" && decisions.push(m.seq)));
    try {
      const start = await fetch(`${base}/api/control/start`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ mode: "practice", hands: 5 }) });
      expect(start.status).toBe(200);
      const session = server.currentSession!;
      const runId = session.runInfo.runId;

      // While a hand is in progress, it is not served.
      await until(() => session.spectatorView().status === "hand_in_progress");
      const live = session.spectatorView().handId!;
      expect((await fetch(`${base}/api/hands/${live}`)).status).toBe(404);

      await session.done;
      expect(session.runInfo.finishReason).toBe("hand limit reached");
      expect(session.persistence).toEqual({ enabled: true, writeErrors: 0, storedHands: 5, conservedHands: 5 });

      // Stored rows: 5 complete hands, every AI decision, chips conserved per hand.
      const rows = await dbh.db.select().from(hands).where(eq(hands.tableId, runId));
      expect(rows.map((h) => h.status)).toEqual(["complete", "complete", "complete", "complete", "complete"]);
      const [{ n: decisionRows }] = (await dbh.db.select({ n: sql<number>`count(*)::int` }).from(aiDecisions).innerJoin(hands, eq(hands.id, aiDecisions.handId)).where(eq(hands.tableId, runId))) as [{ n: number }];
      expect(decisionRows).toBe(decisions.length);
      for (const h of rows) {
        const ps = await dbh.db.select().from(handParticipants).where(eq(handParticipants.handId, h.id));
        expect(ps.reduce((a, p) => a + p.net!, 0)).toBe(0);
        expect(ps.reduce((a, p) => a + p.endStack!, 0)).toBe(ps.reduce((a, p) => a + p.startStack, 0));
        // And the stored hand replays exactly from its seed and actions.
        expect(await replayStoredHand(dbh.db, h.id)).toMatchObject({ seedVerified: true, identical: true });
      }

      // History endpoints: completed hands, chips conserved, no private fields.
      const list = (await (await fetch(`${base}/api/hands?limit=10`)).json()) as { hands: HandSummary[] };
      expect(list.hands).toHaveLength(5);
      expect(list.hands.every((h) => h.chipsConserved && h.runId === runId)).toBe(true);
      for (const summary of list.hands) {
        const res = await fetch(`${base}/api/hands/${summary.handId}`);
        expect(res.status).toBe(200);
        const text = await res.text();
        const detail = JSON.parse(text) as HandDetail;
        expect(detail.events.some((e) => e.type === "HandEnded")).toBe(true);
        for (const word of ["holeCards", "hole_cards", "HoleCardsDealt", "rawContent", "promptHash", "rationale", "seat:"]) expect(text).not.toContain(word);
        // No hole card of a seat that was not shown down appears anywhere.
        const ps = await dbh.db.select().from(handParticipants).where(eq(handParticipants.handId, summary.handId));
        for (const p of ps.filter((x) => !x.shown)) for (const card of p.holeCards) expect(text, `unshown ${card} leaked`).not.toContain(`"${card}"`);
        expect(detail.decisions.length).toBeGreaterThan(0);
      }
      expect((await fetch(`${base}/api/hands/no-such-hand`)).status).toBe(404);
      expect((await fetch(`${base}/api/hands/${encodeURIComponent("x' or 1=1 --")}`)).status).toBe(400);

      // Duplicate writes: re-recording a stored hand's events changes nothing and raises no error.
      const first = rows[0]!;
      const stored = await dbh.db.select().from(handEvents).where(eq(handEvents.handId, first.id));
      const again = new HandRecorder(dbh.db);
      for (const r of stored) {
        again.event({
          seq: r.seq,
          tableId: runId,
          handId: r.handId,
          stateVersion: r.stateVersion,
          at: r.at.getTime(),
          visibility: r.visibility === "public" ? { kind: "public" } : { kind: "seat", seat: Number(r.visibility.split(":")[1]) },
          event: r.payload,
        } as EventEnvelope);
      }
      await again.flush();
      expect(again.errors).toEqual([]);
      const [{ n: after }] = (await dbh.db.select({ n: sql<number>`count(*)::int` }).from(handEvents).where(eq(handEvents.handId, first.id))) as [{ n: number }];
      expect(after).toBe(stored.length);
    } finally {
      await server.close();
    }
  }, 120_000);

  it("survives a killed server: the restart voids the interrupted hand, closes sessions conserving chips, and the browser resynchronizes", async () => {
    const port = 46_000 + Math.floor(Math.random() * 1_000);
    const env = {
      ...process.env,
      DATABASE_URL: dbh.url,
      ARENA_PORT: String(port),
      ARENA_OPERATOR_TOKEN: TOKEN,
      ARENA_DISABLE_LIVE: "1",
      ARENA_PACE_THINK_MS: "0",
      ARENA_PACE_INTERHAND_MS: "50",
      ARENA_PRACTICE_LATENCY_MS: "120",
      ARENA_LEASE_TTL_MS: "1500",
      ARENA_TABLE_KEY: `restart-${port}`,
    };
    const startServer = async (): Promise<ChildProcess> => {
      const child = spawn(process.execPath, ["--import", "tsx", "apps/arena/src/server/main.ts"], { cwd: ROOT, env, stdio: "ignore" });
      await until(async () => {
        try {
          const h = (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as { ownership?: { role: string } };
          return h.ownership?.role === "owner";
        } catch {
          return false;
        }
      }, 30_000, 100);
      return child;
    };
    const base = `http://127.0.0.1:${port}`;
    let child = await startServer();
    const seen: ServerMessage[] = [];
    const connection: string[] = [];
    const socket = new ArenaSocket(`ws://127.0.0.1:${port}/live`, {
      onMessage: (m) => seen.push(m),
      onConnection: (c) => connection.push(c),
    });
    try {
      socket.start();
      await until(() => connection.includes("live"));
      const start = await fetch(`${base}/api/control/start`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ mode: "practice", hands: 50 }) });
      expect(start.status).toBe(200);
      const runId = ((await start.json()) as { run: { runId: string } }).run.runId;
      const count = async (status: "complete" | "in_progress" | "voided") =>
        (await dbh.db.select({ n: sql<number>`count(*)::int` }).from(hands).where(and(eq(hands.tableId, runId), eq(hands.status, status))))[0]!.n;

      await until(async () => (await count("complete")) >= 2 && (await count("in_progress")) === 1);
      child.kill("SIGKILL"); // a crash: no shutdown, no flush
      await new Promise((r) => child.once("exit", r));
      const interrupted = await count("in_progress");
      expect(interrupted).toBe(1);
      await until(() => connection.at(-1) === "reconnecting", 10_000);

      child = await startServer();
      const health = (await (await fetch(`${base}/api/health`)).json()) as { persistence: { recovery: { voidedHands: number; closedSessions: number } } };
      expect(health.persistence.recovery.voidedHands).toBe(interrupted);
      expect(await count("in_progress")).toBe(0);
      expect(await count("voided")).toBe(1);

      // Chips: every completed hand conserves chips, and the closed sessions cash out exactly the chips bought in.
      const sessions = await dbh.db.select().from(seatSessions).where(eq(seatSessions.tableId, runId));
      expect(sessions.length).toBeGreaterThanOrEqual(6);
      expect(sessions.every((s) => s.endedAt !== null && s.cashOut !== null)).toBe(true);
      expect(sessions.reduce((a, s) => a + s.cashOut!, 0)).toBe(sessions.reduce((a, s) => a + s.buyInTotal, 0));
      const list = (await (await fetch(`${base}/api/hands?limit=100`)).json()) as { hands: HandSummary[] };
      const ofRun = list.hands.filter((h) => h.runId === runId);
      expect(ofRun.length).toBe(await count("complete"));
      expect(ofRun.every((h) => h.chipsConserved)).toBe(true);
      const voided = await dbh.db.select({ id: hands.id }).from(hands).where(and(eq(hands.tableId, runId), eq(hands.status, "voided")));
      expect((await fetch(`${base}/api/hands/${voided[0]!.id}`)).status).toBe(404);

      // The browser's socket reconnects to the new server and resynchronizes from a fresh snapshot.
      await until(() => connection.at(-1) === "live", 20_000);
      const hellos = seen.filter((m) => m.type === "hello").map((m) => (m as { epoch: string }).epoch);
      expect(new Set(hellos).size).toBe(2);
      const lastSnapshot = seen.filter((m) => m.type === "snapshot").at(-1) as Extract<ServerMessage, { type: "snapshot" }>;
      expect(lastSnapshot.run).toBeNull(); // nothing restarts on its own
      expect((await (await fetch(`${base}/api/state`)).json()) as { run: null }).toMatchObject({ run: null });
    } finally {
      socket.stop();
      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
    }
  }, 120_000);

  it("stops a run when the session budget is exhausted, finishing the hand and keeping chips balanced", async () => {
    let finishedRun: string | null = null;
    const session = await ArenaSession.create(
      {
        runId: `budget-${Date.now()}`,
        mode: "practice",
        hands: 20,
        // Below one worst-case request reservation: the first reservation is refused.
        sessionCapUsd: 0.003,
        lineup: resolveLineup(registry, defaultLineup(registry), { promptTokens: 1_000 }).lineup!,
        ledgerPath: join(mkdtempSync(join(tmpdir(), "arena-")), "ledger.json"),
        minThinkDisplayMs: 0,
        interHandMs: 10,
        practiceLatencyMs: 0,
        db: dbh.db,
      },
      { event: () => undefined, decision: () => undefined, status: () => undefined, run: (r) => void (r.phase === "finished" && (finishedRun = r.finishReason)), handResult: () => undefined },
    );
    session.start();
    await session.done;
    expect(finishedRun).toBe("session budget exhausted");
    expect(session.statusSnapshot()).toMatchObject({ state: "stopped", chips: { allBalanced: true }, cost: { refused: expect.any(Number) } });
    expect(session.statusSnapshot().cost.refused).toBeGreaterThan(0);
    expect(session.statusSnapshot().completedHands).toBeLessThan(20);
    expect(session.persistence.storedHands).toBe(session.persistence.conservedHands);
  }, 60_000);
});
