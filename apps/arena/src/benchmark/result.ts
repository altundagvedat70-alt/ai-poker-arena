import { asc, eq, sql } from "drizzle-orm";
import { schema, type ArenaDb } from "@arena/db";
import type { ActionIntent, ActionSource, HandEvent } from "@arena/protocol";
import { participantFlags, type ParticipantFlags } from "@arena/stats";
import { replayStoredHand } from "../recording/replay";
import { decisionCategory, ratedEligibility, type DecisionCategory } from "./eligibility";
import { agentIdentity } from "@arena/ai";
import { digest, type ExperimentManifest, type TrialPlan } from "./plan";

export interface ParticipantResult { agentId: string; configHash: string | null; modelId: string | null; seat: number; sessionId: string; net: number; flags: ParticipantFlags; startStack?:number;endStack?:number }
export interface BenchmarkDecision { agentId: string; configHash: string | null; category: DecisionCategory; source: string; latencyMs: number; accountedNano: number; reportedNano: number | null; estimatedNano: number | null }
export interface TrialResult { version: 1; status: "complete" | "invalid"; handId: string; rated: boolean; reasons: string[]; participants: ParticipantResult[]; decisions: BenchmarkDecision[]; button?:number;smallBlind?:number;bigBlind?:number;
  /** Sit-and-go only: the recorded positions the next hand's rotation is derived from. */
  positions?:{buttonSeat:number;smallBlindSeat:number|null;bigBlindSeat:number|null};
  /** Context-aware sit-and-go only: the digest of the hand-start context every dealt-in agent received. */
  context?:{schema:"tournament-context-v1";digest:string} }

/** `seated` names the seats dealt in; it defaults to every planned seat (eliminated tournament seats stay empty). */
export async function buildTrialResult(db: ArenaDb, manifest: ExperimentManifest, trial: TrialPlan, seated: number[] = trial.seats.map((_, seat) => seat), context?: TrialResult["context"]): Promise<TrialResult> {
  const [hand] = await db.select().from(schema.hands).where(eq(schema.hands.id, trial.handId));
  if (!hand || hand.status !== "complete") throw new Error("Trial hand is incomplete");
  const [table] = await db.select().from(schema.arenaTables).where(eq(schema.arenaTables.id, trial.tableId));
  const ps = await db.select({ participant: schema.handParticipants, session: schema.seatSessions }).from(schema.handParticipants)
    .innerJoin(schema.seatSessions, eq(schema.seatSessions.id, schema.handParticipants.seatSessionId)).where(eq(schema.handParticipants.handId, trial.handId));
  const events = await db.select().from(schema.handEvents).where(eq(schema.handEvents.handId, trial.handId)).orderBy(asc(schema.handEvents.seq));
  const decisions = await db.select().from(schema.aiDecisions).where(eq(schema.aiDecisions.handId, trial.handId));
  const costs = await db.execute<{ decision_key: string; amount: string }>(sql`SELECT r.decision_key,sum(r.settled_nano)::text AS amount FROM budget_requests r JOIN benchmark_trials t ON t.budget_session_id=r.session_id WHERE t.experiment_id=${manifest.id} AND t.trial_index=${trial.index} GROUP BY r.decision_key`);
  const flags = participantFlags(events.filter(e => e.visibility === "public").map(e => e.payload as HandEvent));
  let configurationMatches = ps.length === seated.length && ps.every(p => seated.includes(p.participant.seatNo)) && hand.seedCommitment === trial.commitment;
  const participants = ps.sort((a,b) => a.participant.seatNo-b.participant.seatNo).map(({ participant: p, session: s }) => {
    const expected = manifest.config.agents.find(a => a.id === trial.seats[p.seatNo]);
    configurationMatches &&= !!expected && s.agentId === expected.id && s.modelId === agentIdentity(expected).modelId && p.agentConfigHash === digest(expected) && s.agentConfigHash === p.agentConfigHash;
    return { agentId: s.agentId ?? `human:${s.userId ?? s.id}`, configHash: p.agentConfigHash, modelId: s.modelId, seat: p.seatNo, sessionId: s.id, net: p.net ?? 0, flags: flags.find(f => f.seat === p.seatNo)!, startStack:p.startStack,endStack:p.endStack??undefined };
  });
  let unmatchedActions = 0;
  const matched = new Set<string>();
  let turn: { version: number; seat: number } | null = null;
  for (const row of events) {
    const e = row.payload as HandEvent;
    if (e.type === "TurnStarted") turn = { version: row.stateVersion, seat: e.seat };
    if (e.type !== "ActionTaken" || e.source === "auto") continue;
    const d = decisions.find(d => !matched.has(d.id) && d.seatNo === e.seat && d.stateVersion === turn?.version && turn.seat === e.seat);
    if (!d || d.source !== e.source) unmatchedActions++;
    else matched.add(d.id);
  }
  unmatchedActions += decisions.length - matched.size;
  const decisionResults = decisions.map(d => {
    const p = participants.find(p => p.seat === d.seatNo);
    const expected = manifest.config.agents.find(a => a.id === p?.agentId);
    configurationMatches &&= !!expected && d.agentId === p?.agentId && d.modelId === agentIdentity(expected).modelId && d.agentConfigHash === p?.configHash && d.promptVersion === agentIdentity(expected).decisionVersion;
    return { agentId: d.agentId ?? "unknown", configHash: d.agentConfigHash,
      category: expected ? decisionCategory({ source: d.source as ActionSource, errorClass: d.errorClass as Parameters<typeof decisionCategory>[0]["errorClass"], servedModel: d.servedModel,
        promptVersion: d.promptVersion, promptHash: d.promptHash, parsed: d.parsed, finalIntent: d.finalAction as ActionIntent, latencyMs: d.latencyMs }, expected, { timeoutMs: manifest.config.rules.timeoutMs }) : "invalid" as const,
      source: d.source, latencyMs: d.latencyMs ?? 0, accountedNano: Number(costs.rows.find(c => c.decision_key === `${d.turnId}:${d.agentId}`)?.amount ?? 0), reportedNano: d.costUsd === null ? null : Math.round(d.costUsd * 1e9), estimatedNano: d.estimatedCostUsd === null ? null : Math.round(d.estimatedCostUsd * 1e9) };
  });
  const replay = await replayStoredHand(db, trial.handId);
  const conserved = ps.every(p => p.participant.net !== null && p.participant.endStack !== null && p.participant.endStack - p.participant.startStack === p.participant.net) && participants.reduce((n,p) => n+p.net,0) === 0;
  const reasons = ratedEligibility({ recordingComplete: table?.recordingStatus === "valid", replayVerified: replay.identical && replay.seedVerified,
    configurationMatches, conserved, unmatchedActions, human: ps.some(p => p.session.occupantKind === "human"), categories: decisionResults.map(d => d.category) });
  return { version: 1, status: "complete", handId: trial.handId, rated: reasons.length === 0, reasons, participants, decisions: decisionResults,button:hand.buttonSeat,smallBlind:hand.smallBlind,bigBlind:hand.bigBlind,
    ...(manifest.config.championship?.format==="sit-and-go" ? { positions:{ buttonSeat:hand.buttonSeat,smallBlindSeat:hand.smallBlindSeat,bigBlindSeat:hand.bigBlindSeat } } : {}),
    ...(context ? { context } : {}) };
}
