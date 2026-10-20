import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { schema, type ArenaDb } from "@arena/db";

const { aiDecisions, arenaTables, handParticipants, hands, seatSessions } = schema;

export interface RecoveryScope {
  /** Only tables run under this ownership key (M4): never another server's tables. */
  ownerKey: string;
  /** Also recover tables recorded before ownership keys existed (owner_key is null). */
  includeUnkeyed: boolean;
  /** Fencing: throws inside the transaction unless this server holds the key's lease. */
  guard?: (tx: Parameters<Parameters<ArenaDb["transaction"]>[0]>[0]) => Promise<void>;
}

export interface RecoveryReport {
  voidedHands: string[];
  closedSessions: { sessionId: string; occupantKind: "human" | "ai"; userId: string | null; cashOut: number }[];
}

/**
 * Run once at arena start, before any table plays. A hand still marked in
 * progress was interrupted by a crash: it is voided, so its chips return to
 * where they stood when it began. Every seat session still open is closed
 * with the stack it held after its last completed hand:
 *
 *   cash out = buy-ins + Σ net over the session's completed hands
 *
 * Tables then start fresh from their configured occupants. Human wallets are
 * credited from `closedSessions` once wallets exist (M4).
 */
export async function recoverAfterRestart(db: ArenaDb, reason = "arena restarted mid-hand", scope?: RecoveryScope): Promise<RecoveryReport> {
  return db.transaction(async (tx) => {
    if (scope?.guard) await scope.guard(tx);
    // Without a scope (single-arena deployments, M1 tests) every table is ours.
    const owned = scope
      ? or(eq(arenaTables.ownerKey, scope.ownerKey), scope.includeUnkeyed ? isNull(arenaTables.ownerKey) : sql`false`)
      : sql`true`;
    const ownedTables = tx.select({ id: arenaTables.id }).from(arenaTables).where(owned);
    // An interrupted run was never verified complete. Preserve its records, invalidate its results.
    const interrupted = tx.select({ id: arenaTables.id }).from(arenaTables).where(and(owned, eq(arenaTables.recordingStatus, "recording")));
    await tx.update(aiDecisions).set({ rated: false }).where(inArray(aiDecisions.handId, tx.select({ id: hands.id }).from(hands).where(inArray(hands.tableId, interrupted))));
    await tx.update(arenaTables).set({ recordingStatus: "invalid", invalidReason: reason }).where(and(owned, eq(arenaTables.recordingStatus, "recording")));
    const voided = await tx
      .update(hands)
      .set({ status: "voided", voidReason: reason, endedAt: sql`now()` })
      .where(and(eq(hands.status, "in_progress"), inArray(hands.tableId, ownedTables)))
      .returning({ id: hands.id });

    const open = await tx
      .select({
        id: seatSessions.id,
        occupantKind: seatSessions.occupantKind,
        userId: seatSessions.userId,
        buyInTotal: seatSessions.buyInTotal,
      })
      .from(seatSessions)
      .where(and(isNull(seatSessions.endedAt), inArray(seatSessions.tableId, ownedTables)));

    const closedSessions: RecoveryReport["closedSessions"] = [];
    if (open.length > 0) {
      const nets = await tx
        .select({
          sessionId: handParticipants.seatSessionId,
          net: sql<string>`coalesce(sum(${handParticipants.net}), 0)`,
        })
        .from(handParticipants)
        .innerJoin(hands, eq(hands.id, handParticipants.handId))
        .where(
          and(
            eq(hands.status, "complete"),
            inArray(
              handParticipants.seatSessionId,
              open.map((s) => s.id),
            ),
          ),
        )
        .groupBy(handParticipants.seatSessionId);
      const netBySession = new Map(nets.map((n) => [n.sessionId, Number(n.net)]));

      for (const s of open) {
        const cashOut = s.buyInTotal + (netBySession.get(s.id) ?? 0);
        await tx
          .update(seatSessions)
          .set({ endedAt: sql`now()`, cashOut, endReason: "recovered" })
          .where(eq(seatSessions.id, s.id));
        closedSessions.push({ sessionId: s.id, occupantKind: s.occupantKind, userId: s.userId, cashOut });
      }
    }
    return { voidedHands: voided.map((h) => h.id), closedSessions };
  });
}
