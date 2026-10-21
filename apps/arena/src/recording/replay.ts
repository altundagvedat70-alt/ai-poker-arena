import { asc, eq } from "drizzle-orm";
import { ENGINE_ID, EngineTable, verifySeedCommitment } from "@arena/engine-adapter";
import { currentVersions } from "../benchmark/versions";
import { schema, type ArenaDb } from "@arena/db";
import { HAND_EVENT_TYPES, type ActionIntent, type HandEvent } from "@arena/protocol";
import type { ArenaTableConfig } from "../table/types";

const { arenaTables, handEvents, handParticipants, hands } = schema;


export interface ReplayResult {
  handId: string;
  /** The revealed seed matches the commitment published at hand start. */
  seedVerified: boolean;
  /** Replaying seed + actions reproduced every stored hand event exactly. */
  identical: boolean;
  differences: string[];
}

/**
 * Rebuild a completed hand from its seed, seats, blinds and recorded actions,
 * and check that the engine produces exactly the events that were stored.
 */
export async function replayStoredHand(db: ArenaDb, handId: string): Promise<ReplayResult> {
  const [hand] = await db.select().from(hands).where(eq(hands.id, handId));
  if (!hand) throw new Error(`Hand ${handId} not found`);
  if (hand.status !== "complete" || !hand.seed) throw new Error(`Hand ${handId} is ${hand.status}; only complete hands replay`);
  if (hand.engineId !== ENGINE_ID) throw new Error("Incompatible engine version; replay refused");
  const trials = await db.select().from(schema.benchmarkTrials).where(eq(schema.benchmarkTrials.tableId, hand.tableId));
  if (trials[0]) {
    const [experiment] = await db.select().from(schema.benchmarkExperiments).where(eq(schema.benchmarkExperiments.id, trials[0].experimentId));
    const versions = (experiment!.manifest as { config: { versions: { engineDigest: string } } }).config.versions;
    if (versions.engineDigest !== currentVersions().engineDigest) throw new Error("Incompatible engine source version; replay refused");
  }
  const [table] = await db.select().from(arenaTables).where(eq(arenaTables.id, hand.tableId));
  const config = table!.config as ArenaTableConfig;
  const participants = await db.select().from(handParticipants).where(eq(handParticipants.handId, handId));
  const stored = (
    await db.select().from(handEvents).where(eq(handEvents.handId, handId)).orderBy(asc(handEvents.seq))
  )
    .map((row) => row.payload as HandEvent)
    .filter((e) => HAND_EVENT_TYPES.has(e.type));

  const engine = new EngineTable({ smallBlind: hand.smallBlind, bigBlind: hand.bigBlind, maxSeats: config.maxSeats });
  for (const p of participants) engine.sit(p.seatNo, p.seatSessionId, p.startStack, 0);
  const replayed: HandEvent[] = engine
    .startHand(handId, hand.seed, 1, {
      blinds: { buttonSeat: hand.buttonSeat, smallBlindSeat: hand.smallBlindSeat, bigBlindSeat: hand.bigBlindSeat! },
    })
    // The hand number is the live table's counter, not part of the deal.
    .map((e) => (e.event.type === "HandStarted" ? { ...e.event, handNo: hand.handNo } : e.event));

  for (const e of stored) {
    if (e.type !== "ActionTaken") continue;
    const intent: ActionIntent =
      e.action === "bet" || e.action === "raise" ? { kind: e.action, amount: e.streetBet } : { kind: e.action };
    replayed.push(...engine.act(e.seat, intent, e.source, 2).map((x) => x.event));
  }

  const differences: string[] = [];
  const length = Math.max(stored.length, replayed.length);
  for (let i = 0; i < length; i++) {
    const a = canonicalJson(stored[i] ?? null);
    const b = canonicalJson(replayed[i] ?? null);
    if (a !== b) differences.push(`event ${i}: stored ${a} replayed ${b}`);
  }
  const ended = replayed.find(e => e.type === "HandEnded");
  if (!ended || ended.type !== "HandEnded" || canonicalJson(ended.stacks.slice().sort((a,b) => a.seat-b.seat)) !== canonicalJson(participants.map(p => ({ seat: p.seatNo, stack: p.endStack })).sort((a,b) => a.seat-b.seat)) || canonicalJson(ended.net.slice().sort((a,b) => a.seat-b.seat)) !== canonicalJson(participants.map(p => ({ seat: p.seatNo, amount: p.net })).sort((a,b) => a.seat-b.seat))) differences.push("Participant settlement does not match replay");
  const board = replayed.filter(e => e.type === "StreetDealt").at(-1)?.board ?? [];
  if (canonicalJson(board) !== canonicalJson(hand.board ?? []) || ended?.type !== "HandEnded" || ended.winners.reduce((n,w) => n+w.amount,0) !== hand.totalPot) differences.push("Hand summary does not match replay");
  return {
    handId,
    seedVerified: verifySeedCommitment(hand.seed, handId, hand.seedCommitment),
    identical: differences.length === 0,
    differences,
  };
}

/** JSON with object keys sorted: jsonb does not preserve key order. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}
