import { connect, runMigrations } from "@arena/db";
import type { AgentTelemetry } from "@arena/ai";
import { TableLease } from "../server/ownership";
import { recoverAfterRestart } from "../recording/recovery";
import { PostgresBudget } from "./PostgresBudget";

/** CLI paid entry points use the same account and fenced table key as the server. */
export async function openPaidRuntime(cap: number, perDecision: number, telemetry: AgentTelemetry) {
  if (!process.env.DATABASE_URL || process.env.ARENA_PERSISTENCE === "off" || process.env.ARENA_DISABLE_LIVE === "1") throw new Error("Paid commands require enabled persistence and live authorization");
  const db = connect(process.env.DATABASE_URL);
  const lease = new TableLease(db.db, process.env.ARENA_TABLE_KEY ?? "deep-field-1");
  let budget: PostgresBudget;
  let healthy = true;
  let audits: Promise<void> = Promise.resolve();
  let failure: (() => void) | undefined;
  const fail = () => { healthy = false; failure?.(); };
  try {
    await runMigrations(db.db);
    await lease.start({ onAcquired: async () => {
      await PostgresBudget.reconcileOrphans(db.db, lease);
      await recoverAfterRestart(db.db, "paid CLI recovery", { ownerKey: lease.key, includeUnkeyed: lease.key === "deep-field-1", guard: tx => lease.guard(tx) });
    }, onLost: fail });
    if (!lease.isOwner) throw new Error("Another arena owns this table; paid CLI refused");
    budget = await PostgresBudget.open(db.db, lease, cap, perDecision);
  } catch (error) { await lease.release(); await db.close(); throw error; }
  telemetry.onRecord(record => {
    audits = audits.then(() => budget.recordDecision(record)).catch(() => fail());
  });
  const ready = async () => {
    await audits;
    if (!healthy) throw new Error("Paid execution is not healthy");
    await lease.assertOwner();
    if (!healthy) throw new Error("Paid execution is not healthy");
  };
  return {
    db, lease, budget, ready, fail,
    get healthy() { return healthy; },
    onFailure(fn: () => void) { failure = fn; },
    async finalize() {
      await ready();
      await budget.close();
      await ready();
    },
    async close() {
      await audits;
      try {
        await budget.close();
        await recoverAfterRestart(db.db, "paid CLI ended", { ownerKey: lease.key, includeUnkeyed: false, guard: tx => lease.guard(tx) });
        if (!healthy) throw new Error("Paid audit incomplete; results invalid");
      } finally { await lease.release(); await db.close(); }
    },
  };
}
