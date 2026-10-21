import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { ArenaDb } from "@arena/db";
import type { BudgetSnapshot, DecisionBudget, DecisionRecord, Reservation, ReserveResult } from "@arena/ai";
import type { TableLease } from "../server/ownership";

type Tx = Parameters<Parameters<ArenaDb["transaction"]>[0]>[0];
type Account = { total_nano: string; spent_nano: string; reported_nano: string; unreported_nano: string; reserved_total_nano: string; overrun_nano: string; requests: string; refused: string; import_hash: string };
type Request = { session_id: string; model_id: string; reserved_nano: string; settled_nano: string | null; cost_kind: string | null };
const nano = (n: number) => {
  if (!Number.isFinite(n) || n < 0 || !Number.isSafeInteger(Math.ceil(n * 1e9))) throw new Error("Invalid budget amount");
  return Math.ceil(n * 1e9 - 1e-6);
};
const usd = (n: string | number) => Number(n) / 1e9;
const EMPTY: BudgetSnapshot = { totalUsd: 0, spentUsd: 0, reportedUsd: 0, unreportedUsd: 0, reservedTotalUsd: 0, overrunUsd: 0, heldUsd: 0, remainingUsd: 0, requests: 0, refused: 0 };
export const BUDGET_ACCOUNT = "openrouter";

/** One account lock serializes all reservations/settlements across sessions, probes and processes. */
export class PostgresBudget implements DecisionBudget {
  private cached = { ...EMPTY };
  private constructor(private readonly db: ArenaDb, readonly sessionId: string, readonly lease: TableLease, readonly accountId: string) {}

  /** Explicit, no-clobber transfer. The source file is never written or removed. */
  static async importLedger(db: ArenaDb, ledger: unknown, accountId = BUDGET_ACCOUNT): Promise<"imported" | "already imported"> {
    const l = ledger as Record<string, unknown>;
    const fields = ["totalNano", "spentNano", "reportedNano", "unreportedNano", "reservedTotalNano", "overrunNano", "requests", "refused"];
    if (l?.version !== 2 || fields.some(k => typeof l[k] !== "number" || !Number.isSafeInteger(l[k]) || Number(l[k]) < 0) || !(Number(l.totalNano) > 0) || Number(l.reportedNano) + Number(l.unreportedNano) !== l.spentNano) throw new Error("Invalid legacy ledger; accounting was not changed");
    const hash = createHash("sha256").update(JSON.stringify(fields.map(k => l[k]))).digest("hex");
    return db.transaction(async tx => {
      const imported = await tx.execute(sql`INSERT INTO budget_accounts(id,total_nano,spent_nano,reported_nano,unreported_nano,reserved_total_nano,overrun_nano,requests,refused,import_hash)
        VALUES(${accountId},${l.totalNano},${l.spentNano},${l.reportedNano},${l.unreportedNano},${l.reservedTotalNano},${l.overrunNano},${l.requests},${l.refused},${hash}) ON CONFLICT DO NOTHING RETURNING id`);
      const { rows } = await tx.execute<Account>(sql`SELECT * FROM budget_accounts WHERE id=${accountId} FOR UPDATE`);
      if (rows[0]?.import_hash !== hash) throw new Error("Account already exists with a different import; refusing to reset accounting");
      // Exact re-imports are harmless even after spending has changed the account.
      return imported.rows.length ? "imported" : "already imported";
    });
  }

  static async accountSnapshot(db: ArenaDb, accountId = BUDGET_ACCOUNT): Promise<BudgetSnapshot> {
    return db.transaction(tx => PostgresBudget.readSnapshot(tx, accountId));
  }

  static async open(db: ArenaDb, lease: TableLease, capUsd: number, perDecisionUsd: number, accountId = BUDGET_ACCOUNT, experimentId?: string): Promise<PostgresBudget> {
    await lease.assertOwner();
    const id = randomUUID();
    await db.transaction(async tx => {
      await lease.guard(tx);
      const { rows } = await tx.execute(sql`SELECT id FROM budget_accounts WHERE id=${accountId} FOR UPDATE`);
      if (!rows.length) throw new Error("Budget account is not initialized; explicitly import the existing ledger first");
      if (experimentId) {
        const manifest = await tx.execute<{ manifest: { config: { budget: { accountId: string; capNano: number; perDecisionNano: number } } } }>(sql`SELECT manifest FROM benchmark_experiments WHERE id=${experimentId}`);
        const auth = manifest.rows[0]?.manifest.config.budget;
        if (!auth || auth.accountId !== accountId || nano(capUsd) > auth.capNano || nano(perDecisionUsd) > auth.perDecisionNano || lease.key !== `benchmark:${experimentId}`) throw new Error("Experiment budget authorization mismatch");
      }
      await tx.execute(sql`INSERT INTO budget_sessions(id,account_id,cap_nano,per_decision_nano,owner_key,owner_id,epoch,experiment_id)
        VALUES(${id},${accountId},${nano(capUsd)},${nano(perDecisionUsd)},${lease.key},${lease.ownerId},${lease.state.epoch},${experimentId ?? null})`);
    });
    const budget = new PostgresBudget(db, id, lease, accountId); await budget.refresh(); return budget;
  }

  snapshot(): BudgetSnapshot { return { ...this.cached }; }
  async refresh(): Promise<BudgetSnapshot> {
    this.cached = await this.db.transaction(tx => PostgresBudget.readSnapshot(tx, this.accountId, this.sessionId));
    return this.snapshot();
  }

  private static async readSnapshot(tx: Tx, accountId: string, sessionId?: string): Promise<BudgetSnapshot> {
    // Acquire separately: a statement waiting on a row lock retains its original MVCC
    // snapshot for subqueries. The following statement must see newly committed holds.
    await tx.execute(sql`SELECT id FROM budget_accounts WHERE id=${accountId} FOR UPDATE`);
    const { rows } = await tx.execute<Account & { held: string }>(sql`SELECT a.*, coalesce((SELECT sum(reserved_nano) FROM budget_requests WHERE account_id=a.id AND settled_nano IS NULL),0) AS held FROM budget_accounts a WHERE id=${accountId}`);
    const a = rows[0]; if (!a) throw new Error("Budget account is not initialized; explicitly import the existing ledger first");
    let remaining = Number(a.total_nano) - Number(a.spent_nano) - Number(a.held);
    if (sessionId) {
      const s = await tx.execute<{ remaining: string }>(sql`SELECT cap_nano-coalesce((SELECT sum(coalesce(settled_nano,reserved_nano)) FROM budget_requests WHERE session_id=s.id),0) AS remaining FROM budget_sessions s WHERE id=${sessionId}`);
      if (!s.rows[0]) throw new Error("Budget session missing"); remaining = Math.min(remaining, Number(s.rows[0].remaining));
      const experiment = await tx.execute<{ remaining: string }>(sql`SELECT (e.manifest->'config'->'budget'->>'capNano')::bigint -
        coalesce((SELECT sum(coalesce(r.settled_nano,r.reserved_nano)) FROM budget_requests r JOIN budget_sessions b ON b.id=r.session_id WHERE b.experiment_id=e.id),0) AS remaining
        FROM budget_sessions s JOIN benchmark_experiments e ON e.id=s.experiment_id WHERE s.id=${sessionId}`);
      if (experiment.rows[0]) remaining = Math.min(remaining, Number(experiment.rows[0].remaining));
    }
    return { totalUsd: usd(a.total_nano), spentUsd: usd(a.spent_nano), reportedUsd: usd(a.reported_nano), unreportedUsd: usd(a.unreported_nano), reservedTotalUsd: usd(a.reserved_total_nano), overrunUsd: usd(a.overrun_nano), heldUsd: usd(a.held), remainingUsd: usd(remaining), requests: Number(a.requests), refused: Number(a.refused) };
  }

  async reserve(modelId: string, estimateUsd: number, _previous = 0, requestKey?: string): Promise<ReserveResult> {
    if (!requestKey) throw new Error("A durable request id is required");
    const amount = nano(estimateUsd); const decisionKey = requestKey.slice(0, requestKey.lastIndexOf(":"));
    const result = await this.db.transaction(async tx => {
      await this.lease.guard(tx);
      const snapshot = await PostgresBudget.readSnapshot(tx, this.accountId, this.sessionId);
      const previous = await tx.execute<Request>(sql`SELECT * FROM budget_requests WHERE account_id=${this.accountId} AND request_key=${requestKey}`);
      const p = previous.rows[0];
      if (p) {
        if (p.session_id !== this.sessionId || p.model_id !== modelId || Number(p.reserved_nano) !== amount) throw new Error("Conflicting reservation id");
        return { ok: true as const, reservation: { id: requestKey, amountUsd: usd(amount), modelId } };
      }
      const sessions = await tx.execute<{ closed: boolean; per_decision_nano: string }>(sql`SELECT closed,per_decision_nano FROM budget_sessions WHERE id=${this.sessionId} AND owner_id=${this.lease.ownerId} AND epoch=${this.lease.state.epoch}`);
      const session = sessions.rows[0]; if (!session || session.closed) throw new Error("Budget session closed");
      const decisions = await tx.execute<{ total: string }>(sql`SELECT coalesce(sum(reserved_nano),0) AS total FROM budget_requests WHERE session_id=${this.sessionId} AND decision_key=${decisionKey}`);
      const reason = amount + Number(decisions.rows[0]!.total) > Number(session.per_decision_nano) ? "exceeds_per_decision_cap" as const : amount > Math.round(snapshot.remainingUsd * 1e9) ? "insufficient_budget" as const : null;
      if (reason) {
        await tx.execute(sql`UPDATE budget_accounts SET refused=refused+1 WHERE id=${this.accountId}`);
        return { ok: false as const, reason, estimateUsd, remainingUsd: snapshot.remainingUsd };
      }
      await tx.execute(sql`INSERT INTO budget_requests(account_id,request_key,session_id,decision_key,model_id,reserved_nano) VALUES(${this.accountId},${requestKey},${this.sessionId},${decisionKey},${modelId},${amount})`);
      await tx.execute(sql`UPDATE budget_accounts SET reserved_total_nano=reserved_total_nano+${amount} WHERE id=${this.accountId}`);
      return { ok: true as const, reservation: { id: requestKey, amountUsd: usd(amount), modelId } };
    });
    await this.refresh(); return result;
  }

  async authorizeDispatch(reservation: Reservation): Promise<void> {
    await this.lease.assertOwner();
    await this.db.transaction(async tx => {
      await this.lease.guard(tx);
      await tx.execute(sql`SELECT id FROM budget_accounts WHERE id=${this.accountId} FOR UPDATE`);
      const { rows } = await tx.execute(sql`UPDATE budget_requests r SET dispatched=true FROM budget_sessions s
        WHERE r.session_id=s.id AND r.account_id=${this.accountId} AND r.request_key=${String(reservation.id)}
          AND s.id=${this.sessionId} AND s.owner_id=${this.lease.ownerId} AND s.epoch=${this.lease.state.epoch}
          AND NOT s.closed AND NOT r.dispatched AND r.settled_nano IS NULL RETURNING r.request_key`);
      if (!rows.length) throw new Error("Dispatch already claimed or budget session unavailable");
    });
    if (!this.lease.isOwner) throw new Error("Ownership expired before dispatch");
  }

  async settle(reservation: Reservation, cost: { reportedUsd?: number | null; estimatedUsd?: number | null }): Promise<number> {
    const reported = typeof cost.reportedUsd === "number" && Number.isFinite(cost.reportedUsd) && cost.reportedUsd >= 0;
    const amount = nano(reported ? cost.reportedUsd! : cost.estimatedUsd ?? reservation.amountUsd);
    const kind = reported ? "reported" : "estimated";
    const charged = await this.db.transaction(async tx => {
      // Settling a known charge does not dispatch and must work after ownership loss.
      await tx.execute(sql`SELECT id FROM budget_accounts WHERE id=${this.accountId} FOR UPDATE`);
      const { rows } = await tx.execute<Request>(sql`SELECT * FROM budget_requests WHERE account_id=${this.accountId} AND request_key=${String(reservation.id)}`);
      const r = rows[0]; if (!r || r.session_id !== this.sessionId || r.model_id !== reservation.modelId || Number(r.reserved_nano) !== nano(reservation.amountUsd)) throw new Error("Unknown reservation");
      if (r.settled_nano !== null) {
        if (r.cost_kind !== "recovered" && (Number(r.settled_nano) !== amount || r.cost_kind !== kind)) throw new Error("Conflicting settlement; accounting was not changed");
        // Recovery never refunds uncertain spend. A later larger bill still has to count.
        if (r.cost_kind === "recovered" && amount > Number(r.settled_nano)) {
          const extra = amount - Number(r.settled_nano);
          await tx.execute(sql`UPDATE budget_accounts SET spent_nano=spent_nano+${extra},unreported_nano=unreported_nano+${extra},overrun_nano=overrun_nano+${extra} WHERE id=${this.accountId}`);
          await tx.execute(sql`UPDATE budget_requests SET settled_nano=${amount} WHERE account_id=${this.accountId} AND request_key=${String(reservation.id)}`);
          return usd(amount);
        }
        return usd(r.settled_nano);
      }
      await PostgresBudget.charge(tx, this.accountId, String(reservation.id), Number(r.reserved_nano), amount, kind);
      return usd(amount);
    });
    await this.refresh(); return charged;
  }

  private static async charge(tx: Tx, account: string, key: string, reserved: number, amount: number, kind: string): Promise<void> {
    await tx.execute(sql`UPDATE budget_requests SET settled_nano=${amount},cost_kind=${kind},settled_at=clock_timestamp() WHERE account_id=${account} AND request_key=${key}`);
    await tx.execute(sql`UPDATE budget_accounts SET spent_nano=spent_nano+${amount},reported_nano=reported_nano+${kind === "reported" ? amount : 0},unreported_nano=unreported_nano+${kind === "reported" ? 0 : amount},overrun_nano=overrun_nano+${Math.max(0, amount-reserved)},requests=requests+1 WHERE id=${account}`);
  }

  /** Called after acquiring the fenced table lease. Never touches another owner's live sessions. */
  static async reconcileOrphans(db: ArenaDb, lease: TableLease): Promise<number> {
    return db.transaction(async tx => {
      await lease.guard(tx); let recovered = 0;
      const accounts = await tx.execute<{ id: string }>(sql`SELECT id FROM budget_accounts ORDER BY id FOR UPDATE`);
      for (const a of accounts.rows) {
        const sessions = await tx.execute<{ id: string }>(sql`SELECT id FROM budget_sessions WHERE account_id=${a.id} AND owner_key=${lease.key} AND NOT (owner_id=${lease.ownerId} AND epoch=${lease.state.epoch}) AND NOT closed`);
        for (const s of sessions.rows) {
          const requests = await tx.execute<{ request_key: string; reserved_nano: string }>(sql`SELECT request_key,reserved_nano FROM budget_requests WHERE session_id=${s.id} AND settled_nano IS NULL`);
          for (const r of requests.rows) { await this.charge(tx, a.id, r.request_key, Number(r.reserved_nano), Number(r.reserved_nano), "recovered"); recovered++; }
          await tx.execute(sql`UPDATE budget_sessions SET closed=true WHERE id=${s.id}`);
        }
      }
      return recovered;
    });
  }

  /** Standalone paid checks have no played hand; retain their decision audit with their requests. */
  async recordDecision(record: DecisionRecord): Promise<void> {
    if (!record.attempts) return;
    await this.db.transaction(async tx => {
      await this.lease.guard(tx);
      const { rows } = await tx.execute(sql`UPDATE budget_requests SET decision_record=${JSON.stringify(record)}::jsonb
        WHERE session_id=${this.sessionId} AND decision_key=${`${record.turnId}:${record.agentId}`} RETURNING request_key`);
      if (rows.length !== record.attempts) throw new Error("Paid decision audit incomplete");
    });
  }

  async close(): Promise<void> {
    await this.db.transaction(async tx => {
      await tx.execute(sql`SELECT id FROM budget_accounts WHERE id=${this.accountId} FOR UPDATE`);
      const { rows } = await tx.execute<{ request_key: string; reserved_nano: string }>(sql`SELECT request_key,reserved_nano FROM budget_requests WHERE session_id=${this.sessionId} AND settled_nano IS NULL`);
      for (const r of rows) await PostgresBudget.charge(tx, this.accountId, r.request_key, Number(r.reserved_nano), Number(r.reserved_nano), "recovered");
      await tx.execute(sql`UPDATE budget_sessions SET closed=true WHERE id=${this.sessionId}`);
    });
    await this.refresh();
  }
}
