import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { schema, type ArenaDb } from "@arena/db";
import { HandDetailSchema, HandSummarySchema, PublicEventSchema, type HandDetail, type HandSummary, type PublicEvent } from "@arena/protocol";

const { aiDecisions, handEvents, handParticipants, hands, seatSessions } = schema;

/*
 * Saved hand history for spectators. Completed hands only: a hand in
 * progress (or voided after a crash) is never served. Reads select explicit
 * public columns: hole cards (hand_participants.hole_cards), seeds of
 * unfinished hands, prompts, raw model output and rationales are never read
 * here. Events are limited to `visibility = 'public'`, so cards appear only
 * where they were shown down. Every record passes the strict schema.
 */

export async function listHands(db: ArenaDb, opts: { limit: number; before?: Date; runId?: string }): Promise<HandSummary[]> {
  const conditions = [eq(hands.status, "complete"), sql`NOT EXISTS (SELECT 1 FROM benchmark_trials b WHERE b.table_id=${hands.tableId})`];
  if (opts.before) conditions.push(lt(hands.startedAt, opts.before));
  if (opts.runId) conditions.push(eq(hands.tableId, opts.runId));
  const rows = await db
    .select({ id: hands.id, tableId: hands.tableId, handNo: hands.handNo, startedAt: hands.startedAt, endedAt: hands.endedAt, board: hands.board, totalPot: hands.totalPot })
    .from(hands)
    .where(and(...conditions))
    .orderBy(desc(hands.startedAt))
    .limit(Math.min(Math.max(1, opts.limit), 100));
  return summaries(db, rows);
}

export async function handDetail(db: ArenaDb, handId: string): Promise<HandDetail | null> {
  const rows = await db
    .select({ id: hands.id, tableId: hands.tableId, handNo: hands.handNo, startedAt: hands.startedAt, endedAt: hands.endedAt, board: hands.board, totalPot: hands.totalPot })
    .from(hands)
    .where(and(eq(hands.id, handId), eq(hands.status, "complete"), sql`NOT EXISTS (SELECT 1 FROM benchmark_trials b WHERE b.table_id=${hands.tableId})`));
  if (rows.length === 0) return null;
  const [hand] = await summaries(db, rows);
  const events = (
    await db
      .select({ payload: handEvents.payload })
      .from(handEvents)
      .where(and(eq(handEvents.handId, handId), eq(handEvents.visibility, "public")))
      .orderBy(asc(handEvents.seq))
  ).map((r) => PublicEventSchema.parse(r.payload));
  const decisions = (
    await db
      .select({
        seat: aiDecisions.seatNo,
        modelId: aiDecisions.modelId,
        street: aiDecisions.street,
        finalAction: aiDecisions.finalAction,
        source: aiDecisions.source,
        latencyMs: aiDecisions.latencyMs,
        promptTokens: aiDecisions.promptTokens,
        completionTokens: aiDecisions.completionTokens,
        costUsd: aiDecisions.costUsd,
        estimatedCostUsd: aiDecisions.estimatedCostUsd,
        createdAt: aiDecisions.createdAt,
      })
      .from(aiDecisions)
      .where(eq(aiDecisions.handId, handId))
      .orderBy(asc(aiDecisions.createdAt))
  ).map((d) => ({
    seat: d.seat,
    modelId: d.modelId,
    street: d.street,
    action: String((d.finalAction as { kind?: unknown }).kind ?? "unknown"),
    source: d.source as HandDetail["decisions"][number]["source"],
    latencyMs: d.latencyMs,
    promptTokens: d.promptTokens,
    completionTokens: d.completionTokens,
    costUsd: d.costUsd ?? d.estimatedCostUsd,
    costEstimated: d.costUsd === null,
  }));
  return HandDetailSchema.parse({ hand, events, decisions });
}

async function summaries(
  db: ArenaDb,
  rows: { id: string; tableId: string; handNo: number; startedAt: Date; endedAt: Date | null; board: string[] | null; totalPot: number | null }[],
): Promise<HandSummary[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  // Public columns only: never hole_cards.
  const participants = await db
    .select({
      handId: handParticipants.handId,
      seat: handParticipants.seatNo,
      startStack: handParticipants.startStack,
      endStack: handParticipants.endStack,
      net: handParticipants.net,
      label: seatSessions.displayLabel,
      modelId: seatSessions.modelId,
    })
    .from(handParticipants)
    .innerJoin(seatSessions, eq(seatSessions.id, handParticipants.seatSessionId))
    .where(inArray(handParticipants.handId, ids));
  const ends = await db
    .select({ handId: handEvents.handId, payload: handEvents.payload })
    .from(handEvents)
    .where(and(inArray(handEvents.handId, ids), eq(handEvents.type, "HandEnded"), eq(handEvents.visibility, "public")));
  const winnersByHand = new Map<string, HandSummary["winners"]>();
  for (const e of ends) {
    const event = e.payload as Extract<PublicEvent, { type: "HandEnded" }>;
    const bySeat = new Map<number, { seat: number; amount: number; handRank: string | null }>();
    for (const w of event.winners) {
      const prev = bySeat.get(w.seat);
      bySeat.set(w.seat, { seat: w.seat, amount: (prev?.amount ?? 0) + w.amount, handRank: prev?.handRank ?? w.handRank });
    }
    winnersByHand.set(e.handId, [...bySeat.values()]);
  }
  return rows.map((r) => {
    const ps = participants.filter((p) => p.handId === r.id).sort((a, b) => a.seat - b.seat);
    const netSum = ps.reduce((a, p) => a + (p.net ?? 0), 0);
    const startSum = ps.reduce((a, p) => a + p.startStack, 0);
    const endSum = ps.reduce((a, p) => a + (p.endStack ?? 0), 0);
    return HandSummarySchema.parse({
      handId: r.id,
      runId: r.tableId,
      handNo: r.handNo,
      startedAt: r.startedAt.toISOString(),
      endedAt: (r.endedAt ?? r.startedAt).toISOString(),
      board: r.board ?? [],
      totalPot: r.totalPot ?? 0,
      winners: winnersByHand.get(r.id) ?? [],
      seats: ps.map((p) => ({ seat: p.seat, label: p.label, modelId: p.modelId, net: p.net ?? 0 })),
      chipsConserved: ps.length > 0 && netSum === 0 && startSum === endSum && ps.every((p) => p.net !== null && p.endStack !== null),
    });
  });
}
