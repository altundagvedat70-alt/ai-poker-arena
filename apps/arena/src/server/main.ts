import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ModelRegistry } from "@arena/ai";
import { connect, runMigrations } from "@arena/db";
import { recoverAfterRestart } from "../recording/recovery";
import { ArenaServer } from "./ArenaServer";

/*
 * Arena server entry: `pnpm arena:server` (or `pnpm arena:dev` for server + web).
 *
 * Reads ai-poker-arena/.env for OPENROUTER_API_KEY (used only when an
 * operator confirms a live run). ARENA_OPERATOR_TOKEN enables the operator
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
if (process.env.DATABASE_URL && process.env.ARENA_PERSISTENCE !== "off") {
  try {
    db = connect(process.env.DATABASE_URL);
    await runMigrations(db.db);
    const report = await recoverAfterRestart(db.db);
    recovery = { voidedHands: report.voidedHands.length, closedSessions: report.closedSessions.length };
    console.log(`persistence: on; recovery voided ${recovery.voidedHands} interrupted hand(s), closed ${recovery.closedSessions} open seat session(s)`);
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
const registry = ModelRegistry.fromJson(JSON.parse(readFileSync(resolve(ROOT, "config/models.json"), "utf8")));
const server = new ArenaServer({
  registry,
  ledgerPath: resolve(ROOT, ".arena/budget-ledger.json"),
  statusDir: resolve(ROOT, ".arena/runs"),
  // ARENA_DISABLE_LIVE=1 (browser tests, demos): live runs are impossible even with a key in .env.
  apiKey: () => (process.env.ARENA_DISABLE_LIVE === "1" ? undefined : process.env.OPENROUTER_API_KEY?.trim() || undefined),
  operatorToken: process.env.ARENA_OPERATOR_TOKEN || undefined,
  allowedOrigins: origins,
  ...(db ? { db: db.db, recovery } : {}),
  // Spectator pacing (defaults suit watching; tests speed it up).
  pacing: {
    minThinkDisplayMs: Number(process.env.ARENA_PACE_THINK_MS ?? 900),
    interHandMs: Number(process.env.ARENA_PACE_INTERHAND_MS ?? 4_000),
    practiceLatencyMs: Number(process.env.ARENA_PRACTICE_LATENCY_MS ?? 350),
  },
});
const { port: bound } = await server.listen(port, "127.0.0.1");
console.log(
  `arena server on http://127.0.0.1:${bound} (spectator socket /live); operator routes ${process.env.ARENA_OPERATOR_TOKEN ? "enabled" : "DISABLED (no ARENA_OPERATOR_TOKEN)"}; live runs ${process.env.ARENA_DISABLE_LIVE === "1" ? "DISABLED" : "need operator confirmation"}; no run started`,
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void server
      .close()
      .then(() => db?.close())
      .then(() => process.exit(0));
  });
}
