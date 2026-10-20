import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { connect, schema } from "@arena/db";
import { createTestDatabase, testDatabaseAvailable } from "@arena/db/testing";
import { defaultLineup, ModelRegistry, resolveLineup } from "@arena/ai";
import { startMockOpenRouter } from "@arena/mock-openrouter";
import { ArenaSession, type SessionListener } from "../src/server/ArenaSession";
import { ArenaServer } from "../src/server/ArenaServer";
import { TableLease } from "../src/server/ownership";
import { PostgresBudget } from "../src/accounting/PostgresBudget";
import { recoverAfterRestart } from "../src/recording/recovery";
import { reviewRun, listReviewRuns } from "../src/server/review";

const available = await testDatabaseAvailable();
const registry = ModelRegistry.fromJson(JSON.parse(readFileSync(join(import.meta.dirname, "../../../config/models.json"), "utf8")));
const lineup = resolveLineup(registry, defaultLineup(registry), { promptTokens: 1000 }).lineup!;
const silent: SessionListener = { event() {}, decision() {}, status() {}, run() {}, handResult() {} };
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });
async function setup() {
  const h = await createTestDatabase(); cleanup.push(() => h.drop());
  await PostgresBudget.importLedger(h.db, { version: 2, totalNano: 5e9, spentNano: 0, reportedNano: 0, unreportedNano: 0, reservedTotalNano: 0, overrunNano: 0, requests: 0, refused: 0 });
  const lease = new TableLease(h.db, "paid-test", 1500); await lease.start({ onAcquired() {}, onLost() {} }); cleanup.push(() => lease.release());
  const mock = await startMockOpenRouter({ apiKey: "mock-only", costPerRequest: 0.0001, behavior: () => ({ kind: "slow", delayMs: 20, then: { kind: "legal" } }) }); cleanup.push(() => mock.close());
  return { h, lease, mock, async session(db = h.db) {
    return ArenaSession.create({ runId: `live-${Date.now()}`, mode: "live", hands: 3, sessionCapUsd: 1, lineup, ledgerPath: "/unused-do-not-write", apiKey: "mock-only", inferenceBaseUrl: mock.url, db, lease, minThinkDisplayMs: 0, interHandMs: 1 }, silent);
  } };
}
async function until(f: () => boolean) { const end = Date.now() + 5000; while (!f()) { if (Date.now() > end) throw new Error("timeout"); await new Promise(r => setTimeout(r, 10)); } }

describe.skipIf(!available)("paid execution with mock inference and disposable Postgres", () => {
  it("records a complete run and reconciles every mock charge exactly", async () => {
    const { h, mock, session } = await setup(), s = await session(); s.start(); await s.done;
    expect(s.runInfo.finishReason).toBe("hand limit reached"); expect(s.reliable).toBe(true);
    const [table] = await h.db.select().from(schema.arenaTables).where(eq(schema.arenaTables.id, s.runInfo.runId));
    expect(table!.recordingStatus).toBe("valid");
    const budget = await PostgresBudget.accountSnapshot(h.db);
    expect(budget.requests).toBe(mock.requests.length); expect(Math.round(budget.spentUsd * 1e9)).toBe(mock.requests.length * 100_000);
    console.log(JSON.stringify({ reconciliation: "mock paid run", providerRequests: mock.requests.length, chargedNano: Math.round(budget.spentUsd * 1e9), heldNano: Math.round(budget.heldUsd * 1e9), storedHands: s.persistence.storedHands }));
    expect(budget.heldUsd).toBe(0); expect(budget.unreportedUsd).toBe(0);
    expect(s.persistence).toMatchObject({ storedHands: 3, conservedHands: 3, writeErrors: 0 });
    expect(await reviewRun(h.db, s.runInfo.runId)).not.toBeNull();
  });
  it("a failed opening event prevents the first paid request and invalidates the run", async () => {
    const { h, mock, session } = await setup();
    await h.db.execute(sql`CREATE FUNCTION fail_record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected recording failure'; END $$`);
    await h.db.execute(sql`CREATE TRIGGER fail_record BEFORE INSERT ON hand_events FOR EACH ROW EXECUTE FUNCTION fail_record()`);
    const s = await session(); s.start(); await s.done;
    expect(mock.requests).toHaveLength(0); expect(s.reliable).toBe(false);
    expect(s.runInfo.finishReason).toMatch(/infrastructure/);
    const [table] = await h.db.select().from(schema.arenaTables).where(eq(schema.arenaTables.id, s.runInfo.runId)); expect(table!.recordingStatus).toBe("invalid");
    expect(await reviewRun(h.db, s.runInfo.runId)).toBeNull(); expect(await listReviewRuns(h.db, { limit: 100, exclude: null })).toEqual([]);
  });
  it("a failed decision write blocks every following paid decision", async () => {
    const { h, mock, session } = await setup();
    await h.db.execute(sql`CREATE FUNCTION fail_decision() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected decision write failure'; END $$`);
    await h.db.execute(sql`CREATE TRIGGER fail_decision BEFORE INSERT ON ai_decisions FOR EACH ROW EXECUTE FUNCTION fail_decision()`);
    const s = await session(); s.start(); await s.done;
    expect(mock.requests).toHaveLength(1); expect(s.reliable).toBe(false); expect(s.persistence.writeErrors).toBeGreaterThan(0);
    await new Promise(r => setTimeout(r, 100)); expect(mock.requests).toHaveLength(1);
    expect(await reviewRun(h.db, s.runInfo.runId)).toBeNull();
    expect((await PostgresBudget.accountSnapshot(h.db)).heldUsd).toBe(0);
  });
  it("database connectivity loss during inference stops dispatch; incomplete results stay hidden after recovery", async () => {
    const { h, mock, session, lease } = await setup(); const disconnected = connect(h.url);
    const s = await session(disconnected.db); s.start(); await until(() => mock.requests.length === 1);
    await disconnected.close(); await s.done;
    expect(s.reliable).toBe(false); expect(mock.requests).toHaveLength(1);
    expect(await reviewRun(h.db, s.runInfo.runId)).toBeNull();
    await recoverAfterRestart(h.db, "injected connectivity failure", { ownerKey: lease.key, includeUnkeyed: false, guard: tx => lease.guard(tx) });
    const [table] = await h.db.select().from(schema.arenaTables).where(eq(schema.arenaTables.id, s.runInfo.runId)); expect(table!.recordingStatus).toBe("invalid");
    const next = new TableLease(h.db, lease.key, 1500); await lease.release();
    await next.start({ onAcquired: async () => { await PostgresBudget.reconcileOrphans(h.db, next); }, onLost() {} }); cleanup.push(() => next.release());
    expect((await PostgresBudget.accountSnapshot(h.db)).heldUsd).toBe(0);
  });
  it("separates liveness and readiness, refuses paid starts without persistence", async () => {
    const server = new ArenaServer({ registry, ledgerPath: join(mkdtempSync(join(tmpdir(), "phase1-ready-")), "ledger.json"), apiKey: () => "mock-only", operatorToken: "test", allowedOrigins: [] });
    const { port } = await server.listen(0); cleanup.push(() => server.close()); const base = `http://127.0.0.1:${port}`;
    expect((await fetch(`${base}/api/health/live`)).status).toBe(200);
    expect((await fetch(`${base}/api/health/ready`)).status).toBe(503);
    const q = await (await fetch(`${base}/api/quote?hands=1&maxUsd=1`, { headers: { authorization: "Bearer test" } })).json() as { quoteId: string };
    const r = await fetch(`${base}/api/control/start`, { method: "POST", headers: { authorization: "Bearer test" }, body: JSON.stringify({ mode: "live", hands: 1, maxUsd: 1, quoteId: q.quoteId, confirmation: "START LIVE SESSION" }) });
    expect(r.status).toBe(503); expect(server.started.live).toBe(0);
  });
  it("a real database outage terminates dispatch and is conservatively recovered", async () => {
    const { h, mock, session, lease } = await setup();
    mock.setBehavior(() => ({ kind: "slow", delayMs: 250, then: { kind: "legal" } }));
    const name = new URL(h.url).pathname.slice(1);
    if (!/^arena_test_[0-9a-f]+$/.test(name)) throw new Error("Not a disposable database");
    const admin = connect(process.env.TEST_DATABASE_ADMIN_URL!);
    const s = await session(); s.start(); await until(() => mock.requests.length === 1);
    try {
      await admin.db.execute(sql`ALTER DATABASE ${sql.identifier(name)} WITH ALLOW_CONNECTIONS false`);
      await admin.db.execute(sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=${name}`);
      await s.done;
      expect(s.reliable).toBe(false); expect(mock.requests).toHaveLength(1);
    } finally {
      await admin.db.execute(sql`ALTER DATABASE ${sql.identifier(name)} WITH ALLOW_CONNECTIONS true`);
      await admin.close();
    }
    await lease.release();
    const next = new TableLease(h.db, lease.key, 1500); cleanup.push(() => next.release());
    await next.start({ onAcquired: async () => {
      await PostgresBudget.reconcileOrphans(h.db, next);
      await recoverAfterRestart(h.db, "database outage recovery", { ownerKey: next.key, includeUnkeyed: false, guard: tx => next.guard(tx) });
    }, onLost() {} });
    await until(() => next.isOwner);
    expect(await reviewRun(h.db, s.runInfo.runId)).toBeNull();
    const snapshot = await PostgresBudget.accountSnapshot(h.db);
    expect(snapshot.heldUsd).toBe(0); expect(snapshot.spentUsd).toBeGreaterThanOrEqual(0.0001);
    expect(snapshot.requests).toBe(1);
  });
  it("readiness requires an initialized account and fresh ownership", async () => {
    const { h, lease } = await setup();
    const server = new ArenaServer({ registry, ledgerPath: join(mkdtempSync(join(tmpdir(), "phase1-ready-")), "ledger.json"), apiKey: () => undefined, operatorToken: "test", allowedOrigins: [], db: h.db, lease });
    const { port } = await server.listen(0); cleanup.push(() => server.close()); const ready = () => fetch(`http://127.0.0.1:${port}/api/health/ready`);
    expect((await ready()).status).toBe(200); await lease.release(); expect((await ready()).status).toBe(503);
  });
});
