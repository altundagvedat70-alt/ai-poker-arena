import { fork } from "node:child_process";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDatabase, testDatabaseAvailable } from "@arena/db/testing";
import { PostgresBudget } from "../src/accounting/PostgresBudget";
import { TableLease } from "../src/server/ownership";

const available = await testDatabaseAvailable();
const ledger = (spent = 0) => ({ version: 2, totalNano: 5e9, spentNano: spent, reportedNano: spent, unreportedNano: 0, reservedTotalNano: spent, overrunNano: 0, requests: 0, refused: 0 });
describe.skipIf(!available)("transactional budget accounting (disposable Postgres)", () => {
  let dbh: Awaited<ReturnType<typeof createTestDatabase>>;
  const leases: TableLease[] = [];
  beforeAll(async () => { dbh = await createTestDatabase(); });
  afterAll(async () => { for (const l of leases) await l.release(); await dbh?.drop(); });
  async function setup(spent = 0, key = randomUUID()) {
    const account = randomUUID(); await PostgresBudget.importLedger(dbh.db, ledger(spent), account);
    const lease = new TableLease(dbh.db, key, 1500); leases.push(lease);
    await lease.start({ onAcquired() {}, onLost() {} });
    return { account, lease, open: (cap = 5, perDecision = 1) => PostgresBudget.open(dbh.db, lease, cap, perDecision, account) };
  }
  it("never provisions or resets money implicitly; imports exact balances and rejects changed imports", async () => {
    const missing = await setup();
    await expect(PostgresBudget.open(dbh.db, missing.lease, 5, 1, "missing")).rejects.toThrow(/explicitly import/);
    const l = ledger(83_802_666), account = randomUUID();
    await PostgresBudget.importLedger(dbh.db, l, account);
    await PostgresBudget.importLedger(dbh.db, l, account);
    expect(await PostgresBudget.accountSnapshot(dbh.db, account)).toMatchObject({ totalUsd: 5, spentUsd: 0.083802666, remainingUsd: 4.916197334 });
    await expect(PostgresBudget.importLedger(dbh.db, ledger(), account)).rejects.toThrow(/refusing to reset/);
  });
  it("serializes competing managers and sessions without overspend or lost settlements", async () => {
    const h = await setup(4.8e9); const a = await h.open(), b = await h.open();
    const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).reserve("mock", 0.05, 0, `decision-${i}:1`)));
    expect(rs.filter(r => r.ok)).toHaveLength(4);
    expect((await PostgresBudget.accountSnapshot(dbh.db, h.account)).heldUsd).toBe(0.2);
    await Promise.all(rs.map((r, i) => r.ok ? (i % 2 ? a : b).settle(r.reservation, { reportedUsd: 0.05 }) : undefined));
    expect(await PostgresBudget.accountSnapshot(dbh.db, h.account)).toMatchObject({ spentUsd: 5, remainingUsd: 0, heldUsd: 0, requests: 4 });
  });
  it("reserves idempotently, permits one dispatch claim, and settles exactly once", async () => {
    const h = await setup(), b = await h.open();
    const [a, repeat] = await Promise.all([b.reserve("mock", 0.4, 0, "same:1"), b.reserve("mock", 0.4, 0, "same:1")]);
    expect(a).toEqual(repeat); if (!a.ok) throw new Error("not reserved");
    await b.authorizeDispatch(a.reservation);
    await expect(b.authorizeDispatch(a.reservation)).rejects.toThrow(/already claimed/);
    await Promise.all(Array.from({ length: 12 }, () => b.settle(a.reservation, { reportedUsd: 0.2 })));
    expect(await b.refresh()).toMatchObject({ spentUsd: 0.2, requests: 1, heldUsd: 0, reservedTotalUsd: 0.4 });
    await expect(b.settle(a.reservation, { reportedUsd: 0.3 })).rejects.toThrow(/Conflicting settlement/);
    expect((await b.refresh()).spentUsd).toBe(0.2);
    await expect(b.reserve("another", 0.4, 0, "same:1")).rejects.toThrow(/Conflicting reservation/);
  });
  it("enforces cumulative decision and session caps in the database", async () => {
    const h = await setup(), b = await h.open(0.5, 0.3);
    const r = await b.reserve("mock", 0.2, 0, "turn:agent:1"); if (!r.ok) throw new Error("not reserved");
    await b.settle(r.reservation, { reportedUsd: 0.01 });
    expect(await b.reserve("mock", 0.2, 0, "turn:agent:2")).toMatchObject({ ok: false, reason: "exceeds_per_decision_cap" });
    const x = await b.reserve("mock", 0.3, 0, "other:1"); expect(x.ok).toBe(true);
    expect(await b.reserve("mock", 0.2, 0, "third:1")).toMatchObject({ ok: false, reason: "insufficient_budget" });
    await b.close();
  });
  it("preserves a hold through SIGKILL and reconciles it once under a new fenced owner", async () => {
    const account = randomUUID(), key = randomUUID(); await PostgresBudget.importLedger(dbh.db, ledger(), account);
    const child = fork(join(import.meta.dirname, "fixtures/budget-worker.ts"), [], { execArgv: ["--import", "tsx"], env: { ...process.env, PHASE1_DB: dbh.url, PHASE1_ACCOUNT: account, PHASE1_KEY: key }, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    try {
      await new Promise<void>((resolve, reject) => { child.once("message", m => (m as { ready?: boolean }).ready ? resolve() : reject(new Error("worker failed"))); child.once("exit", code => reject(new Error(`worker exited ${code}`))); });
      expect((await PostgresBudget.accountSnapshot(dbh.db, account)).heldUsd).toBe(0.4);
      const exit = new Promise(r => child.once("exit", r)); child.kill("SIGKILL"); await exit;
      expect((await PostgresBudget.accountSnapshot(dbh.db, account)).heldUsd).toBe(0.4);
      const lease = new TableLease(dbh.db, key, 600); leases.push(lease);
      await lease.start({ onAcquired: async () => { await PostgresBudget.reconcileOrphans(dbh.db, lease); }, onLost() {} });
      const deadline = Date.now() + 5000; while (!lease.isOwner && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
      expect(lease.isOwner).toBe(true);
      expect(await PostgresBudget.reconcileOrphans(dbh.db, lease)).toBe(0);
      expect(await PostgresBudget.accountSnapshot(dbh.db, account)).toMatchObject({ spentUsd: 0.4, heldUsd: 0, unreportedUsd: 0.4, requests: 1 });
    } finally { child.kill("SIGKILL"); }
  });
  it("a database write failure rolls back reservations and settlements", async () => {
    const h = await setup(), b = await h.open();
    const r = await b.reserve("mock", 0.4, 0, "outage:1"); if (!r.ok) throw new Error("not reserved");
    await dbh.db.execute(sql`CREATE FUNCTION phase1_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected outage'; END $$`);
    await dbh.db.execute(sql`CREATE TRIGGER phase1_fail BEFORE UPDATE ON budget_accounts FOR EACH ROW EXECUTE FUNCTION phase1_fail()`);
    try {
      await expect(b.settle(r.reservation, { reportedUsd: 0.2 })).rejects.toThrow();
      await expect(b.reserve("mock", 0.3, 0, "outage2:1")).rejects.toThrow();
      expect(await b.refresh()).toMatchObject({ spentUsd: 0, heldUsd: 0.4, requests: 0 });
    } finally { await dbh.db.execute(sql`DROP TRIGGER phase1_fail ON budget_accounts`); await dbh.db.execute(sql`DROP FUNCTION phase1_fail()`); }
    await b.settle(r.reservation, { reportedUsd: 0.2 });
    expect((await b.refresh()).spentUsd).toBe(0.2);
  });
  it("recovery preserves other live keys and never refunds uncertain charges on a late reply", async () => {
    const h = await setup(), other = new TableLease(dbh.db, randomUUID(), 1500); leases.push(other);
    await other.start({ onAcquired() {}, onLost() {} });
    const a = await h.open(), b = await PostgresBudget.open(dbh.db, other, 5, 1, h.account);
    const ar = await a.reserve("mock", 0.4, 0, "old-key:1"), br = await b.reserve("mock", 0.3, 0, "live-key:1");
    if (!ar.ok || !br.ok) throw new Error("not reserved");
    await h.lease.release();
    const next = new TableLease(dbh.db, h.lease.key, 1500); leases.push(next);
    await next.start({ onAcquired: async () => { await PostgresBudget.reconcileOrphans(dbh.db, next); }, onLost() {} });
    expect(await PostgresBudget.accountSnapshot(dbh.db, h.account)).toMatchObject({ spentUsd: 0.4, heldUsd: 0.3, requests: 1 });
    await a.settle(ar.reservation, { reportedUsd: 0.1 });
    expect((await PostgresBudget.accountSnapshot(dbh.db, h.account)).spentUsd).toBe(0.4);
    await a.settle(ar.reservation, { reportedUsd: 0.6 }); await a.settle(ar.reservation, { reportedUsd: 0.6 });
    await b.settle(br.reservation, { reportedUsd: 0.2 });
    expect(await PostgresBudget.accountSnapshot(dbh.db, h.account)).toMatchObject({ spentUsd: 0.8, heldUsd: 0, requests: 2, overrunUsd: 0.2 });
    await expect(a.authorizeDispatch(ar.reservation)).rejects.toThrow();
  });
});
