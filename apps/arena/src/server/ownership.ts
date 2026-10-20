import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import type { ArenaDb } from "@arena/db";

/*
 * Table ownership (M4 phase 1).
 *
 * One arena process owns a table key at a time, through a lease row in
 * Postgres (`table_leases`). Times come from the database clock, never from
 * the servers', so clock skew cannot create two owners.
 *
 * - acquire: atomic upsert that succeeds only if the lease is free, expired,
 *   or already ours; every acquisition bumps `epoch` (the fencing token).
 * - heartbeat: extends the lease only while owner and epoch still match; if
 *   that fails the lease is lost and the server must stop at once.
 * - guard: every recorder write runs `SELECT ... FOR SHARE` on our lease row
 *   inside its transaction and aborts if we no longer hold it. A server that
 *   was paused past its lease (or partitioned) therefore cannot write after
 *   a new owner took over: no split brain in the database.
 * - recovery after acquiring is scoped to this key, so a server can never
 *   void another live server's hand.
 */

export interface LeaseState {
  key: string;
  ownerId: string;
  /** "acquiring": the lease is ours but recovery has not finished; no games yet. */
  role: "owner" | "acquiring" | "standby" | "lost";
  epoch: number | null;
}

export class LeaseLostError extends Error {
  constructor(key: string) {
    super(`Lease for table ${key} is no longer held by this server`);
    this.name = "LeaseLostError";
  }
}

export class TableLease {
  readonly ownerId: string;
  private epoch: number | null = null;
  private role: LeaseState["role"] = "standby";
  private timer: ReturnType<typeof setInterval> | null = null;
  private onLost: (() => void) | null = null;
  private onAcquired: (() => Promise<void> | void) | null = null;
  private stopped = false;
  private expiresLocallyAt = 0;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly db: ArenaDb,
    readonly key: string,
    private readonly ttlMs = 15_000,
    ownerId?: string,
  ) {
    this.ownerId = ownerId ?? `arena-${randomBytes(6).toString("hex")}`;
  }

  get state(): LeaseState {
    this.expireLocally();
    return { key: this.key, ownerId: this.ownerId, role: this.role, epoch: this.epoch };
  }

  get isOwner(): boolean {
    this.expireLocally();
    return this.role === "owner";
  }

  private expireLocally(): void {
    if ((this.role === "owner" || this.role === "acquiring") && performance.now() >= this.expiresLocallyAt) this.markLost();
  }

  private confirmUntil(requestStarted: number): void {
    // Start of request, not receipt of reply: network/lock delay cannot extend a lease.
    this.expiresLocallyAt = requestStarted + this.ttlMs;
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => this.expireLocally(), Math.max(0, this.expiresLocallyAt - performance.now()));
    this.expiryTimer.unref();
  }

  /** A paid dispatch needs a fresh database check as well as the local deadline. */
  async assertOwner(): Promise<void> {
    if (!this.isOwner) throw new LeaseLostError(this.key);
    try { await this.db.transaction((tx) => this.guard(tx)); }
    catch { this.markLost(); throw new LeaseLostError(this.key); }
    if (!this.isOwner) throw new LeaseLostError(this.key);
  }

  /**
   * Try once to take the lease. Returns true when this server is the owner.
   */
  async tryAcquire(): Promise<boolean> {
    const started = performance.now();
    const rows = await this.db.execute<{ epoch: number }>(sql`
      INSERT INTO table_leases (key, owner_id, epoch, acquired_at, expires_at)
      VALUES (${this.key}, ${this.ownerId}, 1, now(), now() + ${`${this.ttlMs} milliseconds`}::interval)
      ON CONFLICT (key) DO UPDATE
        SET owner_id = EXCLUDED.owner_id,
            epoch = table_leases.epoch + 1,
            acquired_at = now(),
            expires_at = EXCLUDED.expires_at
        WHERE table_leases.expires_at < now()
      RETURNING epoch`);
    const row = rows.rows[0];
    if (!row) return false;
    if (this.stopped) {
      await this.db.execute(sql`UPDATE table_leases SET expires_at=clock_timestamp() WHERE key=${this.key} AND owner_id=${this.ownerId} AND epoch=${Number(row.epoch)}`);
      return false;
    }
    this.epoch = Number(row.epoch);
    // Not "owner" until onAcquired (recovery) has completed: see becomeOwner().
    this.role = "acquiring";
    this.confirmUntil(started);
    this.expireLocally();
    return this.role === "acquiring";
  }

  /** Recovery done: from now on the server may run games. */
  private async becomeOwner(): Promise<void> {
    try {
      await this.onAcquired?.();
    } catch (error) {
      // Recovery failed: give the lease back rather than run on an unrecovered table.
      console.error(`ownership: recovery failed (${(error as Error).name}); releasing ${this.key}`);
      await this.db
        .execute(sql`UPDATE table_leases SET expires_at = now() WHERE key = ${this.key} AND owner_id = ${this.ownerId} AND epoch = ${this.epoch}`)
        .catch(() => undefined);
      this.epoch = null;
      this.role = "standby";
      return;
    }
    this.expireLocally();
    if (this.role === "acquiring") this.role = "owner";
  }

  /**
   * Run until stopped: as owner, heartbeat; as standby, retry acquisition.
   * `onAcquired` runs (awaited) each time ownership is gained, before the
   * server accepts control requests; `onLost` runs when it is lost.
   */
  async start(handlers: { onAcquired: () => Promise<void> | void; onLost: () => void }): Promise<void> {
    this.onAcquired = handlers.onAcquired;
    this.onLost = handlers.onLost;
    if (await this.tryAcquire()) await this.becomeOwner();
    const every = Math.max(200, Math.floor(this.ttlMs / 3));
    this.timer = setInterval(() => void this.tick(), every);
  }

  private ticking = false;
  private async tick(): Promise<void> {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    try {
      if (this.role === "owner" || this.role === "acquiring") {
        const ok = await this.heartbeat();
        if (!ok) this.markLost();
      } else if (await this.tryAcquire()) {
        await this.becomeOwner();
      }
    } catch {
      // Uncertain ownership must stop dispatch immediately, even before local expiry.
      this.markLost();
    } finally {
      this.ticking = false;
    }
  }

  async heartbeat(): Promise<boolean> {
    this.expireLocally();
    if (this.epoch === null) return false;
    const epoch = this.epoch;
    const started = performance.now();
    const rows = await this.db.execute(sql`
      UPDATE table_leases SET expires_at = now() + ${`${this.ttlMs} milliseconds`}::interval
      WHERE key = ${this.key} AND owner_id = ${this.ownerId} AND epoch = ${this.epoch} AND expires_at > now()
      RETURNING 1`);
    if (this.epoch !== epoch || rows.rows.length !== 1) return false;
    this.confirmUntil(started);
    this.expireLocally();
    return this.epoch === epoch;
  }

  private markLost(): void {
    if (this.role !== "owner" && this.role !== "acquiring") return;
    this.role = "lost";
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.epoch = null;
    this.onLost?.();
    // After losing, compete again as a standby.
    this.role = "standby";
  }

  /** Inside a write transaction: abort unless this server still holds the lease (fencing). */
  async guard(tx: { execute: ArenaDb["execute"] }): Promise<void> {
    this.expireLocally();
    if (this.epoch === null) throw new LeaseLostError(this.key);
    const epoch = this.epoch;
    const rows = await tx.execute(sql`
      SELECT 1 FROM table_leases
      WHERE key = ${this.key} AND owner_id = ${this.ownerId} AND epoch = ${epoch} AND expires_at > now()
      FOR SHARE`);
    this.expireLocally();
    if (rows.rows.length !== 1 || this.epoch !== epoch) {
      queueMicrotask(() => this.markLost());
      throw new LeaseLostError(this.key);
    }
  }

  /** Graceful shutdown: let a standby take over immediately. */
  async release(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    if (this.epoch === null) return;
    await this.db
      .execute(sql`UPDATE table_leases SET expires_at = now() WHERE key = ${this.key} AND owner_id = ${this.ownerId} AND epoch = ${this.epoch}`)
      .catch(() => undefined);
    this.epoch = null;
    this.role = "standby";
  }

  /** Stop heartbeating without releasing (tests: simulate a hung owner). */
  halt(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }
}
