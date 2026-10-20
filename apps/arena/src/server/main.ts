import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ModelRegistry, fetchCatalog } from "@arena/ai";
import { connect, runMigrations } from "@arena/db";
import { recoverAfterRestart } from "../recording/recovery";
import { openRouterKeySource } from "./apiKey";
import { PostgresBudget } from "../accounting/PostgresBudget";
import { ArenaServer } from "./ArenaServer";
import { TableLease } from "./ownership";

/** The table this server competes to own (one authoritative server per key). */
const TABLE_KEY = process.env.ARENA_TABLE_KEY ?? "deep-field-1";
const DEFAULT_TABLE_KEY = "deep-field-1";

/*
 * Arena server entry: `pnpm arena:server` (or `pnpm arena:dev` for server + web).
 *
 * The OpenRouter key comes from OPENROUTER_API_KEY_FILE (deployment) or
 * OPENROUTER_API_KEY in ai-poker-arena/.env, and is used only when an
 * operator confirms a live run or a live model check (see apiKey.ts). ARENA_OPERATOR_TOKEN enables the operator
 * routes; the web app's server receives the same token from the dev launcher.
 * Starts no run on its own.
 */

const ROOT = resolve(import.meta.dirname, "../../../..");
try {
  process.loadEnvFile(resolve(ROOT, ".env"));
} catch {
  // No .env: rely on the process environment.
}

const port = Number(process.env.ARENA_PORT ?? 4100);

// Persistence: DATABASE_URL (from .env) enables recording, crash recovery and saved-hand history.
let db: ReturnType<typeof connect> | null = null;
let recovery: { voidedHands: number; closedSessions: number } | null = null;
let lease: TableLease | null = null;
if (process.env.DATABASE_URL && process.env.ARENA_PERSISTENCE !== "off") {
  try {
    db = connect(process.env.DATABASE_URL);
    await runMigrations(db.db);
    lease = new TableLease(db.db, TABLE_KEY, Number(process.env.ARENA_LEASE_TTL_MS ?? 15_000));
    console.log(`persistence: on; table key ${TABLE_KEY}; server ${lease.ownerId}`);
  } catch (error) {
    // Never print the URL or driver text (it can carry credentials).
    console.error(`persistence: unavailable (${(error as { code?: string }).code ?? (error as Error).name}); continuing without it`);
    await db?.close().catch(() => undefined);
    db = null;
  }
} else {
  console.log("persistence: off (no DATABASE_URL)");
}
const origins = (process.env.ARENA_WEB_ORIGINS ?? "http://127.0.0.1:3000,http://localhost:3000").split(",").map((o) => o.trim());
const apiKey = openRouterKeySource();
const registry = ModelRegistry.fromJson(JSON.parse(readFileSync(resolve(ROOT, "config/models.json"), "utf8")));
const server = new ArenaServer({
  registry,
  ledgerPath: resolve(ROOT, ".arena/budget-ledger.json"),
  statusDir: resolve(ROOT, ".arena/runs"),
  // ARENA_DISABLE_LIVE=1 (browser tests, demos): live runs are impossible even with a key.
  apiKey,
  tableKey: TABLE_KEY,
  // The public model catalog (free, no key): availability and price checks for the Models screen.
  fetchCatalog: process.env.ARENA_CATALOG_CHECK === "off" ? null : () => fetchCatalog(),
  operatorToken: process.env.ARENA_OPERATOR_TOKEN || undefined,
  allowedOrigins: origins,
  ...(lease && db ? { db: db.db, recovery, lease } : {}),
  // Deployment: ARENA_ACCESS_MODE=owner with ARENA_OWNER_PASSPHRASE_HASH (pnpm owner:hash).
  access:
    process.env.ARENA_ACCESS_MODE === "owner"
      ? (() => {
          const hash = process.env.ARENA_OWNER_PASSPHRASE_HASH;
          if (!hash?.startsWith("scrypt:")) {
            console.error("ARENA_ACCESS_MODE=owner needs ARENA_OWNER_PASSPHRASE_HASH (pnpm owner:hash); refusing to start open.");
            process.exit(1);
          }
          return { mode: "owner" as const, ownerPassphraseHash: hash, ownerName: process.env.ARENA_OWNER_NAME ?? "Owner" };
        })()
      : { mode: "open" as const },
  humans: {
    maxHumans: 1,
    actionMs: Number(process.env.ARENA_HUMAN_ACTION_MS ?? 20_000),
    disconnectGraceMs: Number(process.env.ARENA_DISCONNECT_GRACE_MS ?? 30_000),
  },
  // Spectator pacing (defaults suit watching; tests speed it up).
  pacing: {
    minThinkDisplayMs: Number(process.env.ARENA_PACE_THINK_MS ?? 900),
    interHandMs: Number(process.env.ARENA_PACE_INTERHAND_MS ?? 4_000),
    practiceLatencyMs: Number(process.env.ARENA_PRACTICE_LATENCY_MS ?? 350),
  },
});
// Loopback by default; containers set ARENA_HOST=0.0.0.0 (the port is never published, only the edge reaches it).
const host = process.env.ARENA_HOST ?? "127.0.0.1";
const { port: bound } = await server.listen(port, host);

// Ownership: run games only while holding the table's lease. On every acquisition,
// recover this key's interrupted hands (never another server's).
if (lease && db) {
  const handle = db;
  const owned = lease;
  await owned.start({
    onAcquired: async () => {
      await PostgresBudget.reconcileOrphans(handle.db, owned);
      const report = await recoverAfterRestart(handle.db, "arena restarted mid-hand", {
        ownerKey: TABLE_KEY,
        includeUnkeyed: TABLE_KEY === DEFAULT_TABLE_KEY,
        guard: (tx) => owned.guard(tx),
      });
      recovery = { voidedHands: report.voidedHands.length, closedSessions: report.closedSessions.length };
      server.setRecovery(recovery);
      console.log(`ownership: owner of ${TABLE_KEY} (epoch ${owned.state.epoch}); recovery voided ${recovery.voidedHands} hand(s), closed ${recovery.closedSessions} session(s)`);
    },
    onLost: () => {
      console.error(`ownership: lost ${TABLE_KEY}; stopping the active run`);
      server.ownershipLost();
    },
  });
  if (!owned.isOwner) console.log(`ownership: standby for ${TABLE_KEY} (another server owns it)`);
}
console.log(
  `arena server on http://${host}:${bound} (spectator socket /live); operator routes ${process.env.ARENA_OPERATOR_TOKEN ? "enabled" : "DISABLED (no ARENA_OPERATOR_TOKEN)"}; live runs ${process.env.ARENA_DISABLE_LIVE === "1" ? "DISABLED" : "need operator confirmation"}; OpenRouter key ${apiKey.describe()}; access ${process.env.ARENA_ACCESS_MODE === "owner" ? "OWNER-ONLY" : "open (development)"}; no run started`,
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void server
      .close()
      .then(() => lease?.release())
      .then(() => db?.close())
      .then(() => process.exit(0));
  });
}
