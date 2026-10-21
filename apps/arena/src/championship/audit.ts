import { asc, eq } from "drizzle-orm";
import { schema, type ArenaDb } from "@arena/db";
import { agentIdentity, buildMessages, canonical, digest, promptHash } from "@arena/ai";
import { projectForAgent } from "@arena/projector";
import type { AgentView, HandEvent } from "@arena/protocol";
import { snapshotDigest } from "../agents/hunter/agent";
import { decide as hunterDecide } from "../agents/hunter/policy";
import { ExperimentStore } from "../benchmark/store";
import { gameModeOf, trialTable } from "../benchmark/runner";
import { FakeScheduler } from "../table/scheduler";
import { attachTournamentContext } from "./context";
import { tournamentProgress } from "./tournament";

export interface DecisionAudit { hands: number; decisions: number; verified: number; mismatches: string[];
  /** Local-policy decisions re-executed on the rebuilt snapshot with the same recorded result. */
  reexecuted: number }

/**
 * Per-decision verification of what each sit-and-go agent was actually shown, separate from the hand-level
 * context digest (which only proves the authoritative hand-start state).
 *
 * For every played hand: take the boundary implied by the verified prefix (stacks, positions, level and,
 * for v2, the hand context), build the table exactly as live play does, deal it from the revealed seed and
 * replay the recorded actions. At each recorded decision, rebuild that seat's snapshot and messages through
 * the live code path and compare the prompt hash with the one the decision audit stored. For a local
 * policy the stored hash is the snapshot digest, and the policy is also re-executed on the rebuilt
 * snapshot: its intent must equal both the recorded intent and the action the table applied. Reads
 * durable records only; it needs no seed key and dispatches nothing.
 */
export async function auditDecisionSnapshots(db: ArenaDb, experimentId: string): Promise<DecisionAudit> {
  const store = new ExperimentStore(db), manifest = await store.manifest(experimentId), match = manifest.matches?.[0];
  if (manifest.config.championship?.format !== "sit-and-go" || !match) throw new Error("Not a sit-and-go tournament");
  const rows = await store.results(experimentId), mode = gameModeOf(manifest)!;
  const audit: DecisionAudit = { hands: 0, decisions: 0, verified: 0, mismatches: [], reexecuted: 0 };
  for (const row of rows) {
    if (row.status !== "complete" || !row.result) continue;
    const trial = manifest.schedule[row.index]!;
    const prefix = rows.map(r => r.index >= row.index ? { ...r, status: "pending", result: null } : r);
    const { next, boundary } = tournamentProgress(manifest, match, prefix);
    if (next !== row.index || !boundary) { audit.mismatches.push(`trial ${row.index}: not reachable from the verified prefix`); continue; }
    const [hand] = await db.select().from(schema.hands).where(eq(schema.hands.id, trial.handId));
    const decisions = await db.select({ turnId: schema.aiDecisions.turnId, promptHash: schema.aiDecisions.promptHash, promptVersion: schema.aiDecisions.promptVersion, seat: schema.aiDecisions.seatNo,
      parsed: schema.aiDecisions.parsed, finalAction: schema.aiDecisions.finalAction, agentConfigHash: schema.aiDecisions.agentConfigHash, source: schema.aiDecisions.source })
      .from(schema.aiDecisions).where(eq(schema.aiDecisions.handId, trial.handId));
    const actions = (await db.select().from(schema.handEvents).where(eq(schema.handEvents.handId, trial.handId)).orderBy(asc(schema.handEvents.seq)))
      .map(e => e.payload as HandEvent).flatMap(e => e.type === "ActionTaken" && e.source !== "auto" ? [e] : []);
    if (!hand?.seed) { audit.mismatches.push(`trial ${row.index}: seed not revealed`); continue; }
    audit.hands++;
    const { actor } = trialTable(manifest, trial, hand.seed, new FakeScheduler(), boundary), shown = new Map<string, AgentView>();
    try {
      actor.start();
      for (const action of actions) {
        const turn = actor.openTurn;
        if (!turn || turn.seat !== action.seat) { audit.mismatches.push(`trial ${row.index}: replay diverged before seat ${action.seat} acted`); break; }
        let view = projectForAgent(actor.projectionSource(), turn.seat);
        if (boundary.context) view = attachTournamentContext(view, boundary.context);
        shown.set(turn.turnId, view);
        const intent = action.action === "bet" || action.action === "raise" ? { kind: action.action, amount: action.streetBet } : { kind: action.action };
        if (!actor.submitAction(turn.seat, intent, { source: action.source, turnId: turn.turnId }).ok) { audit.mismatches.push(`trial ${row.index}: recorded action refused on replay`); break; }
      }
    } finally { actor.stop(); }
    for (const d of decisions) {
      audit.decisions++;
      const view = d.turnId ? shown.get(d.turnId) : undefined, agent = manifest.config.agents.find(a => a.id === trial.seats[d.seat]);
      if (!view || !agent) { audit.mismatches.push(`trial ${row.index} turn ${d.turnId}: no such decision on replay`); continue; }
      const versionOk = d.promptVersion === agentIdentity(agent).decisionVersion && d.agentConfigHash === digest(agent);
      if (agent.kind === "llm") {
        if (versionOk && promptHash(buildMessages(view, mode)) === d.promptHash) audit.verified++;
        else audit.mismatches.push(`trial ${row.index} turn ${d.turnId}: prompt differs from the decision audit`);
        continue;
      }
      // A local policy decision: same snapshot, and the same decision when the policy is run again.
      const recorded = d.parsed as { intent?: unknown } | null;
      if (!versionOk || snapshotDigest(view) !== d.promptHash) { audit.mismatches.push(`trial ${row.index} turn ${d.turnId}: snapshot differs from the decision audit`); continue; }
      // Timeouts and fallbacks applied no policy intent: the snapshot match is all there is to verify.
      if (d.source !== "model") { audit.verified++; continue; }
      const again = hunterDecide(view, agent.policy.parameters).intent;
      if (recorded?.intent !== undefined && canonical(recorded.intent) === canonical(d.finalAction) && canonical(again) === canonical(recorded.intent)) { audit.verified++; audit.reexecuted++; }
      else audit.mismatches.push(`trial ${row.index} turn ${d.turnId}: policy re-execution differs from the recorded or applied decision`);
    }
  }
  return audit;
}
