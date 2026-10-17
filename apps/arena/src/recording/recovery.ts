import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { schema, type ArenaDb } from "@arena/db";

const { handParticipants, hands, seatSessions } = schema;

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
export async function recoverAfterRestart(db: ArenaDb, reason = "arena restarted mid-hand"): Promise<RecoveryReport> {
  return db.transaction(async (tx) => {
    const voided = await tx
      .update(hands)
      .set({ status: "voided", voidReason: reason, endedAt: sql`now()` })
      .where(eq(hands.status, "in_progress"))
      .returning({ id: hands.id });

    const open = await tx
      .select({
        id: seatSessions.id,
        occupantKind: seatSessions.occupantKind,
        userId: seatSessions.userId,
        buyInTotal: seatSessions.buyInTotal,
      })
      .from(seatSessions)
      .where(isNull(seatSessions.endedAt));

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
