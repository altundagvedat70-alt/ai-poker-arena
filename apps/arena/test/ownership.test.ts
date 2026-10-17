import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, gt, sql } from "drizzle-orm";
import { schema } from "@arena/db";
import { createTestDatabase, testDatabaseAvailable } from "@arena/db/testing";

/*
 * M4 phase 1: table ownership with independent arena server processes on one
 * shared Postgres. Practice runs only (no key is ever given: live disabled).
 */

const ROOT = join(import.meta.dirname, "../../..");
const TOKEN = "ownership-test-token-0123456789";
const TTL = 1_500;
const available = await testDatabaseAvailable();
const { hands, tableLeases } = schema;

async function until(cond: () => boolean | Promise<boolean>, ms = 30_000, step = 50): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, step));
  }
}

interface Arena {
  child: ChildProcess;
  base: string;
  health(): Promise<{ ownership: { role: string; epoch: number | null; ownerId: string }; persistence: { recovery: { voidedHands: number } | null; run: unknown } }>;
  state(): Promise<{ run: { runId: string; phase: string; finishReason: string | null } | null }>;
  start(hands: number): Promise<{ status: number; body: { run?: { runId: string }; error?: string } }>;
}

const children: ChildProcess[] = [];

function arena(dbUrl: string, key: string): Promise<Arena> {
  const port = 47_000 + Math.floor(Math.random() * 2_000);
  const child = spawn(process.execPath, ["--import", "tsx", "apps/arena/src/server/main.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      ARENA_PORT: String(port),
      ARENA_OPERATOR_TOKEN: TOKEN,
      ARENA_DISABLE_LIVE: "1",
      ARENA_TABLE_KEY: key,
      ARENA_LEASE_TTL_MS: String(TTL),
      ARENA_PACE_THINK_MS: "0",
      ARENA_PACE_INTERHAND_MS: "50",
      ARENA_PRACTICE_LATENCY_MS: "100",
    },
    stdio: "ignore",
  });
  children.push(child);
  const base = `http://127.0.0.1:${port}`;
  const a: Arena = {
    child,
    base,
    health: async () => (await fetch(`${base}/api/health`)).json() as never,
    state: async () => (await fetch(`${base}/api/state`)).json() as never,
    start: async (n) => {
      const res = await fetch(`${base}/api/control/start`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ mode: "practice", hands: n }) });
      return { status: res.status, body: (await res.json()) as never };
    },
  };
  return until(async () => {
    try {
      const h = await a.health();
      return h.ownership !== undefined;
    } catch {
      return false;
    }
  }, 30_000, 100).then(() => a);
}

describe.skipIf(!available)("table ownership across arena processes (Postgres)", () => {
  let dbh: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeAll(async () => {
    dbh = await createTestDatabase();
  });
  afterAll(async () => {
    for (const c of children) c.kill("SIGKILL");
    await dbh?.drop();
  });

  const count = async (runId: string, status: "complete" | "in_progress" | "voided") =>
    (await dbh.db.select({ n: sql<number>`count(*)::int` }).from(hands).where(and(eq(hands.tableId, runId), eq(hands.status, status))))[0]!.n;

  it("one owner per table key: the second server stands by, takes over after a crash, and recovers only the orphaned hand", async () => {
    const a = await arena(dbh.url, "shared-1");
    await until(async () => (await a.health()).ownership.role === "owner");
    const b = await arena(dbh.url, "shared-1");
    await new Promise((r) => setTimeout(r, TTL)); // give B a chance to (wrongly) take the lease
    expect((await b.health()).ownership.role).toBe("standby");
    const refused = await b.start(5);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/standby/);

    const run = (await a.start(50)).body.run!.runId;
    await until(async () => (await count(run, "complete")) >= 1 && (await count(run, "in_progress")) === 1);
    a.child.kill("SIGKILL");
    await new Promise((r) => a.child.once("exit", r));
    expect(await count(run, "in_progress")).toBe(1);

    // B takes over once A's lease expires, voiding exactly A's orphaned hand.
    await until(async () => (await b.health()).ownership.role === "owner", 15_000);
    const h = await b.health();
    expect(h.persistence.recovery!.voidedHands).toBe(1);
    expect(h.ownership.epoch).toBe(2);
    expect(await count(run, "in_progress")).toBe(0);
    expect(await count(run, "voided")).toBe(1);
    // And B can run the table.
    const next = await b.start(1);
    expect(next.status).toBe(200);
    await until(async () => (await b.state()).run?.phase === "finished");
    expect(await count(next.body.run!.runId, "complete")).toBe(1);
    b.child.kill("SIGTERM");
  }, 120_000);

  it("servers with different table keys never cancel each other's active hands (the M3.5 issue)", async () => {
    const a = await arena(dbh.url, "table-a");
    await until(async () => (await a.health()).ownership.role === "owner");
    const run = (await a.start(40)).body.run!.runId;
    await until(async () => (await count(run, "in_progress")) === 1 && (await count(run, "complete")) >= 1);
    const before = await count(run, "complete");

    // A second, independent arena starts on the same database (its own key) and runs its recovery.
    const c = await arena(dbh.url, "table-c");
    await until(async () => (await c.health()).ownership.role === "owner");
    expect((await c.health()).persistence.recovery!.voidedHands).toBe(0);

    // A's table keeps playing: nothing of A's was voided, and new hands keep completing.
    await until(async () => (await count(run, "complete")) >= before + 2, 30_000);
    expect(await count(run, "voided")).toBe(0);
    expect((await a.state()).run!.phase).toBe("running");
    a.child.kill("SIGTERM");
    c.child.kill("SIGTERM");
  }, 120_000);

  it("no split brain: a frozen owner that resumes after losing its lease stops at once and writes nothing", async () => {
    const a = await arena(dbh.url, "fenced");
    await until(async () => (await a.health()).ownership.role === "owner");
    const b = await arena(dbh.url, "fenced");
    const run = (await a.start(60)).body.run!.runId;
    await until(async () => (await count(run, "complete")) >= 1 && (await count(run, "in_progress")) === 1);

    a.child.kill("SIGSTOP"); // A hangs: no heartbeat, but it still believes it owns the table
    await until(async () => (await b.health()).ownership.role === "owner", 25_000);
    const [lease] = await dbh.db.select().from(tableLeases).where(eq(tableLeases.key, "fenced"));
    const takeover = lease!.acquiredAt;
    expect(lease!.ownerId).toBe((await b.health()).ownership.ownerId);
    expect(await count(run, "in_progress")).toBe(0); // B voided A's hand

    a.child.kill("SIGCONT"); // A wakes up mid-hand
    await until(async () => (await a.state()).run?.phase === "finished", 15_000);
    const st = await a.state();
    expect(st.run!.finishReason).toMatch(/ownership lost/);
    expect((await a.health()).ownership.role).toBe("standby");

    // Nothing A did after the takeover reached the database.
    await new Promise((r) => setTimeout(r, 1_000));
    const late = await dbh.db.select({ id: hands.id }).from(hands).where(and(eq(hands.tableId, run), gt(hands.startedAt, takeover)));
    expect(late).toEqual([]);
    expect(await count(run, "in_progress")).toBe(0);
    a.child.kill("SIGTERM");
    b.child.kill("SIGTERM");
  }, 120_000);
});
