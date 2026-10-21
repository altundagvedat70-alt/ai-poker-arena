import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { schema, type ArenaDb } from "@arena/db";
import {
  ReviewRunSchema,
  ReviewRunSummarySchema,
  type PublicEvent,
  type ReviewAction,
  type ReviewHand,
  type ReviewPlayerStats,
  type ReviewRun,
  type ReviewRunSummary,
} from "@arena/protocol";

const { aiDecisions, arenaTables, handEvents, handParticipants, hands, seatSessions } = schema;

/*
 * Owner review of finished games: every seat's hole cards, every action with the
 * model's stated rationale and (where the provider returned it) its reasoning
 * text, and per-player statistics. Owner-only (operator token behind the owner
 * session), and never for the game still in progress: a seated owner cannot use
 * it to see opponents' cards mid-game. Completed hands only.
 */

const modeOf = (runId: string): ReviewRunSummary["mode"] => (runId.startsWith("live-") ? "live" : runId.startsWith("practice-") ? "practice" : "other");

export async function listReviewRuns(db: ArenaDb, opts: { limit: number; exclude: string | null }): Promise<ReviewRunSummary[]> {
  const rows = await db
    .select({
      runId: hands.tableId,
      hands: sql<number>`count(*)::int`,
      startedAt: sql<Date>`min(${hands.startedAt})`,
      endedAt: sql<Date>`max(coalesce(${hands.endedAt}, ${hands.startedAt}))`,
    })
    .from(hands)
    .where(and(eq(hands.status, "complete"), sql`NOT EXISTS (SELECT 1 FROM benchmark_trials b WHERE b.table_id=${hands.tableId})`, inArray(hands.tableId, db.select({ id: arenaTables.id }).from(arenaTables).where(inArray(arenaTables.recordingStatus, ["valid", "legacy"])))))
    .groupBy(hands.tableId)
    .orderBy(desc(sql`min(${hands.startedAt})`))
    .limit(Math.min(Math.max(1, opts.limit), 100) + 1);
  const runs = rows.filter((r) => r.runId !== opts.exclude).slice(0, opts.limit);
  if (runs.length === 0) return [];
  const ids = runs.map((r) => r.runId);
  const decisions = await db
    .select({
      runId: hands.tableId,
      n: sql<number>`count(*)::int`,
      fallbacks: sql<number>`sum(case when ${aiDecisions.source} like 'fallback%' then 1 else 0 end)::int`,
      cost: sql<number>`coalesce(sum(coalesce(${aiDecisions.costUsd}, ${aiDecisions.estimatedCostUsd}, 0)), 0)::float8`,
    })
    .from(aiDecisions)
    .innerJoin(hands, eq(hands.id, aiDecisions.handId))
    .where(and(inArray(hands.tableId, ids), eq(hands.status, "complete")))
    .groupBy(hands.tableId);
  const players = await db
    .selectDistinct({ runId: seatSessions.tableId, label: seatSessions.displayLabel, seat: seatSessions.seatNo })
    .from(seatSessions)
    .where(inArray(seatSessions.tableId, ids))
    .orderBy(asc(seatSessions.seatNo));
  return runs.map((r) => {
    const d = decisions.find((x) => x.runId === r.runId);
    return ReviewRunSummarySchema.parse({
      runId: r.runId,
      mode: modeOf(r.runId),
      startedAt: new Date(r.startedAt).toISOString(),
      endedAt: new Date(r.endedAt).toISOString(),
      hands: r.hands,
      decisions: d?.n ?? 0,
      fallbacks: d?.fallbacks ?? 0,
      // Practice decisions are free (mock provider); a stored mock cost is not money.
      costUsd: modeOf(r.runId) === "live" ? Math.round((d?.cost ?? 0) * 1e6) / 1e6 : 0,
      players: [...new Set(players.filter((p) => p.runId === r.runId).map((p) => p.label))],
    });
  });
}

export async function reviewRun(db: ArenaDb, runId: string): Promise<ReviewRun | null> {
  if ((await db.execute(sql`SELECT 1 FROM benchmark_trials WHERE table_id=${runId}`)).rows.length) return null;
  const [table] = await db.select({ status: arenaTables.recordingStatus }).from(arenaTables).where(eq(arenaTables.id, runId));
  if (!table || !["valid", "legacy"].includes(table.status)) return null;
  const handRows = await db
    .select({ id: hands.id, handNo: hands.handNo, startedAt: hands.startedAt, endedAt: hands.endedAt, board: hands.board, totalPot: hands.totalPot, buttonSeat: hands.buttonSeat })
    .from(hands)
    .where(and(eq(hands.tableId, runId), eq(hands.status, "complete")))
    .orderBy(asc(hands.handNo));
  if (handRows.length === 0) return null;
  const ids = handRows.map((h) => h.id);
  const live = modeOf(runId) === "live";

  const participants = await db
    .select({
      handId: handParticipants.handId,
      seat: handParticipants.seatNo,
      cards: handParticipants.holeCards,
      startStack: handParticipants.startStack,
      net: handParticipants.net,
      vpip: handParticipants.vpip,
      pfr: handParticipants.pfr,
      sawFlop: handParticipants.sawFlop,
      showdown: handParticipants.wentToShowdown,
      wonShowdown: handParticipants.wonAtShowdown,
      label: seatSessions.displayLabel,
      modelId: seatSessions.modelId,
      configHash: handParticipants.agentConfigHash,
      sessionId: seatSessions.id,
    })
    .from(handParticipants)
    .innerJoin(seatSessions, eq(seatSessions.id, handParticipants.seatSessionId))
    .where(inArray(handParticipants.handId, ids));
  const events = await db
    .select({ handId: handEvents.handId, payload: handEvents.payload })
    .from(handEvents)
    .where(and(inArray(handEvents.handId, ids), eq(handEvents.visibility, "public")))
    .orderBy(asc(handEvents.handId), asc(handEvents.seq));
  const decisions = await db
    .select({
      handId: aiDecisions.handId,
      seat: aiDecisions.seatNo,
      street: aiDecisions.street,
      source: aiDecisions.source,
      rationale: aiDecisions.publicRationale,
      reasoning: aiDecisions.reasoningText,
      latencyMs: aiDecisions.latencyMs,
      costUsd: aiDecisions.costUsd,
      estimatedCostUsd: aiDecisions.estimatedCostUsd,
      attempts: aiDecisions.attempts,
      errorClass: aiDecisions.errorClass,
      modelId: aiDecisions.modelId,
    })
    .from(aiDecisions)
    .where(inArray(aiDecisions.handId, ids))
    .orderBy(asc(aiDecisions.createdAt));

  const reviewHands: ReviewHand[] = handRows.map((h) => {
    const ps = participants.filter((p) => p.handId === h.id).sort((a, b) => a.seat - b.seat);
    const labelOf = (seat: number) => ps.find((p) => p.seat === seat)?.label ?? `Seat ${seat}`;
    const pending = decisions.filter((d) => d.handId === h.id);
    let street = "preflop";
    const actions: ReviewAction[] = [];
    let winners: ReviewHand["winners"] = [];
    for (const e of events.filter((x) => x.handId === h.id)) {
      const ev = e.payload as PublicEvent;
      if (ev.type === "StreetDealt") street = ev.street;
      if (ev.type === "HandEnded") winners = ev.winners.map((w) => ({ seat: w.seat, amount: w.amount, handRank: w.handRank }));
      if (ev.type !== "ActionTaken") continue;
      // The AI decision behind this action: the next unmatched one of this seat on this street.
      const k = pending.findIndex((d) => d.seat === ev.seat && d.street === street);
      const d = k >= 0 && !ev.source.startsWith("human") ? pending.splice(k, 1)[0]! : null;
      actions.push({
        street,
        seat: ev.seat,
        label: labelOf(ev.seat),
        action: ev.action,
        streetBet: ev.streetBet,
        chipsAdded: ev.chipsAdded,
        allIn: ev.allIn,
        source: ev.source,
        decision: d
          ? {
              rationale: d.rationale ?? "",
              reasoning: d.reasoning,
              latencyMs: d.latencyMs,
              costUsd: live ? (d.costUsd ?? d.estimatedCostUsd) : 0,
              attempts: d.attempts ?? 1,
              errorClass: d.errorClass,
            }
          : null,
      });
    }
    return {
      handId: h.id,
      handNo: h.handNo,
      board: h.board ?? [],
      totalPot: h.totalPot ?? 0,
      buttonSeat: h.buttonSeat ?? null,
      winners,
      seats: ps.map((p) => ({ seat: p.seat, label: p.label, modelId: p.modelId, cards: p.cards ?? [], startStack: p.startStack, net: p.net ?? 0, showdown: Boolean(p.showdown) })),
      actions,
    };
  });

  // Per player (a model, or the human by name), across every seat it played.
  const stats = new Map<string, ReviewPlayerStats & { latencies: number[] }>();
  const statFor = (label: string, modelId: string | null, identity: string) => {
    const key = identity;
    let s = stats.get(key);
    if (!s) {
      s = {
        key,
        label,
        modelId,
        seats: [],
        hands: 0,
        vpip: 0,
        pfr: 0,
        sawFlop: 0,
        showdowns: 0,
        showdownWins: 0,
        net: 0,
        decisions: 0,
        fallbacks: 0,
        avgLatencyMs: null,
        costUsd: 0,
        actions: { fold: 0, check: 0, call: 0, bet: 0, raise: 0, all_in: 0 },
        latencies: [],
      };
      stats.set(key, s);
    }
    return s;
  };
  for (const p of participants) {
    const s = statFor(p.label, p.modelId, p.modelId ? `${p.modelId}${p.configHash ? `:${p.configHash}` : ""}` : `human:${p.sessionId}`);
    if (!s.seats.includes(p.seat)) s.seats.push(p.seat);
    s.hands++;
    s.vpip += p.vpip ? 1 : 0;
    s.pfr += p.pfr ? 1 : 0;
    s.sawFlop += p.sawFlop ? 1 : 0;
    s.showdowns += p.showdown ? 1 : 0;
    s.showdownWins += p.wonShowdown ? 1 : 0;
    s.net += p.net ?? 0;
  }
  for (const h of reviewHands) {
    for (const a of h.actions) {
      const seat = h.seats.find((x) => x.seat === a.seat);
      if (!seat) continue;
      const p = participants.find(p => p.handId === h.handId && p.seat === a.seat)!;
      const s = statFor(seat.label, seat.modelId, p.modelId ? `${p.modelId}${p.configHash ? `:${p.configHash}` : ""}` : `human:${p.sessionId}`);
      if (a.action in s.actions) s.actions[a.action as keyof ReviewPlayerStats["actions"]]++;
    }
  }
  for (const d of decisions) {
    const p = participants.find((x) => x.handId === d.handId && x.seat === d.seat);
    if (!p) continue;
    const s = statFor(p.label, p.modelId, p.modelId ? `${p.modelId}${p.configHash ? `:${p.configHash}` : ""}` : `human:${p.sessionId}`);
    s.decisions++;
    if (d.source.startsWith("fallback")) s.fallbacks++;
    if (d.source === "model" || d.source === "corrected") s.latencies.push(d.latencyMs ?? 0);
    if (live) s.costUsd += d.costUsd ?? d.estimatedCostUsd ?? 0;
  }
  const players = [...stats.values()]
    .map(({ latencies, ...s }) => ({
      ...s,
      seats: s.seats.sort((a, b) => a - b),
      avgLatencyMs: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null,
      costUsd: Math.round(s.costUsd * 1e6) / 1e6,
    }))
    .sort((a, b) => b.net - a.net);

  const summary: ReviewRunSummary = {
    runId,
    mode: modeOf(runId),
    startedAt: handRows[0]!.startedAt.toISOString(),
    endedAt: (handRows.at(-1)!.endedAt ?? handRows.at(-1)!.startedAt).toISOString(),
    hands: handRows.length,
    decisions: decisions.length,
    fallbacks: decisions.filter((d) => d.source.startsWith("fallback")).length,
    costUsd: Math.round(players.reduce((a, p) => a + p.costUsd, 0) * 1e6) / 1e6,
    players: players.map((p) => p.label),
  };
  return ReviewRunSchema.parse({ run: summary, players, hands: reviewHands });
}
