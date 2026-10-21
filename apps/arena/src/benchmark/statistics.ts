import { agentIdentity } from "@arena/ai";
import { sql } from "drizzle-orm";
import { type ArenaDb } from "@arena/db";
import { digest, rotationsPerBlock, type ExperimentManifest } from "./plan";
import { ExperimentStore } from "./store";
import type { BenchmarkDecision, ParticipantResult, TrialResult } from "./result";

const mean = (xs: number[]) => xs.reduce((n,x) => n+x,0) / xs.length;
const ratio = (n: number, d: number) => d ? n/d : null;
/** Conservative two-sided 95% t critical values, rounded upward. For df>30 use df30. */
const critical = [0, 12.707, 4.303, 3.183, 2.777, 2.571, 2.447, 2.365, 2.307, 2.263, 2.229, 2.201, 2.179, 2.161, 2.145, 2.132, 2.120, 2.110, 2.102, 2.094, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.049, 2.046, 2.043];
export function clusterInterval(blockMeans: number[]): [number, number] | null {
  if (blockMeans.length < 2 || blockMeans.some(x => !Number.isFinite(x))) return null;
  const m = mean(blockMeans), variance = blockMeans.reduce((n,x) => n+(x-m)**2,0)/(blockMeans.length-1);
  const width = critical[Math.min(blockMeans.length-1,30)]! * Math.sqrt(variance/blockMeans.length);
  return [m-width, m+width];
}

export interface AgentAnalysis {
  agentId: string; configHash: string; modelId: string; hands: number; netChips: number; bbPer100: number | null; ci95BbPer100: [number,number] | null;
  vpip: number | null; pfr: number | null; aggressionFactor: number | null; aggressionFrequency: number | null;
  sawFlop: number | null; wentToShowdown: number | null; wonAtShowdown: number | null;
  decisions: number; latency: { meanMs: number | null; p50Ms: number | null; p95Ms: number | null };
  accountedCostUsd: number; costPerDecisionUsd: number | null; costPer100HandsUsd: number | null;
  fallbackRate: number | null; correctionRate: number | null; categories: Record<string,number>;
}
export type ResultRow = { index: number; block: number; status: string; result: TrialResult | null };

export function analyzeResults(manifest: ExperimentManifest, rows: ResultRow[]) {
  // Whitelist exact schedule slots. Reject duplicated/missing/foreign observations.
  if (new Set(rows.map(r => r.index)).size !== rows.length || rows.some(r => !Number.isInteger(r.index) || manifest.schedule[r.index]?.block !== r.block)) throw new Error("Invalid or duplicate experiment observations");
  const blocks = new Map<number,ResultRow[]>();
  for (const r of rows) { const group=blocks.get(r.block) ?? []; group.push(r); blocks.set(r.block,group); }
  const identities = new Map(manifest.config.agents.map(a => [a.id,{ hash:digest(a), modelId:agentIdentity(a).modelId }]));
  const rotations=rotationsPerBlock(manifest), players=manifest.config.rules.variant==="6-max-nlhe"?6:2;
  const elimination=manifest.config.championship?.mode==="elimination";
  // A sit-and-go deals in only its surviving entrants; every other design deals in every seat.
  const dealt=(n:number)=>manifest.config.championship?.format==="sit-and-go"?n>=2&&n<=players:n===players;
  const plannedBlocks=new Set(manifest.schedule.map(t=>t.block)).size;
  const validBlocks: number[] = [];
  for (let b = 0; b < plannedBlocks; b++) {
    const block = blocks.get(b) ?? [];
    if (block.length === rotations && block.every(r => r.status === "complete" && r.result?.status === "complete" && r.result.rated && r.result.handId === manifest.schedule[r.index]!.handId && r.result.reasons.length === 0
      && dealt(r.result.participants.length) && new Set(r.result.participants.map(p => p.seat)).size === r.result.participants.length && new Set(r.result.participants.map(p => p.agentId)).size === r.result.participants.length
      && r.result.participants.every(p => p.agentId === manifest.schedule[r.index]!.seats[p.seat] && Number.isSafeInteger(p.net) && p.configHash === identities.get(p.agentId)?.hash && p.modelId === identities.get(p.agentId)?.modelId)
      && r.result.participants.reduce((n,p) => n+p.net,0) === 0)) validBlocks.push(b);
  }
  const validSet = new Set(validBlocks), ratedRows = rows.filter(r => validSet.has(r.block));
  const allComplete = rows.filter(r => r.status === "complete" && r.result);
  const blockMeans = new Map<string,number[]>();
  const agents: AgentAnalysis[] = manifest.config.agents.map(agent => {
    const ps: ParticipantResult[] = ratedRows.flatMap(r => r.result!.participants.filter(p => p.agentId === agent.id && p.configHash === digest(agent)));
    const ds: BenchmarkDecision[] = allComplete.flatMap(r => r.result!.decisions.filter(d => d.agentId === agent.id && d.configHash === digest(agent)));
    const means = validBlocks.filter(b=>blocks.get(b)!.some(r=>r.result!.participants.some(p=>p.agentId===agent.id))).map(b => mean(blocks.get(b)!.flatMap(r => r.result!.participants.filter(p => p.agentId === agent.id).map(p => p.net / manifest.config.rules.bigBlind * 100))));
    blockMeans.set(agent.id,means);
    const enough = !elimination && means.length >= manifest.config.eligibility.minBlocks && ps.length >= manifest.config.eligibility.minHandsPerAgent;
    const categories: Record<string,number> = {};
    ds.forEach(d => { categories[d.category] = (categories[d.category] ?? 0)+1; });
    const latency = ds.map(d => d.latencyMs).sort((a,b) => a-b);
    const flags = ps.map(p => p.flags), sum = (f: (p: ParticipantResult["flags"]) => number) => flags.reduce((n,p) => n+f(p),0);
    const bets = sum(f => f.postflop.bets+f.postflop.raises), calls = sum(f => f.postflop.calls), folds = sum(f => f.postflop.folds);
    const showdowns = sum(f => Number(f.wentToShowdown)), flops = sum(f => Number(f.sawFlop));
    const cost = ds.reduce((n,d) => n+d.accountedNano,0)/1e9;
    // Diagnostics intentionally include excluded completed trials. Their costs/decisions
    // must not disappear with performance exclusions. Cost/100 uses that same hand set.
    const diagnosticHands = allComplete.reduce((n,r) => n+r.result!.participants.filter(p => p.agentId === agent.id).length,0);
    return { agentId: agent.id, configHash: digest(agent), modelId: agentIdentity(agent).modelId, hands: ps.length, netChips: ps.reduce((n,p) => n+p.net,0), bbPer100: !elimination && means.length ? mean(means) : null,
      ci95BbPer100: enough ? clusterInterval(means) : null, vpip: ratio(sum(f => Number(f.vpip)),ps.length), pfr: ratio(sum(f => Number(f.pfr)),ps.length),
      aggressionFactor: ratio(bets,calls), aggressionFrequency: ratio(bets,bets+calls+folds), sawFlop: ratio(flops,ps.length), wentToShowdown: ratio(showdowns,flops), wonAtShowdown: ratio(sum(f => Number(f.wonAtShowdown)),showdowns),
      decisions: ds.length, latency: { meanMs: latency.length ? mean(latency) : null, p50Ms: latency.length ? latency[Math.ceil(latency.length*.5)-1]! : null, p95Ms: latency.length ? latency[Math.ceil(latency.length*.95)-1]! : null },
      accountedCostUsd: cost, costPerDecisionUsd: ratio(cost,ds.length), costPer100HandsUsd: ratio(cost*100,diagnosticHands),
      fallbackRate: ratio(ds.filter(d => d.source.startsWith("fallback")).length,ds.length), correctionRate: ratio(ds.filter(d => d.source === "corrected").length,ds.length), categories };
  });
  const pairedComparisons = agents.flatMap((a,i) => agents.slice(i+1).map(b => {
    const common=validBlocks.filter(k=>blocks.get(k)!.every(r=>r.result!.participants.some(p=>p.agentId===a.agentId)&&r.result!.participants.some(p=>p.agentId===b.agentId)));
    const differences=common.map(k=>mean(blocks.get(k)!.map(r=>{const ps=r.result!.participants;return (ps.find(p=>p.agentId===a.agentId)!.net-ps.find(p=>p.agentId===b.agentId)!.net)/manifest.config.rules.bigBlind*100;})));
    const enough = !elimination && common.length>=manifest.config.eligibility.minBlocks && common.length*rotations>=manifest.config.eligibility.minHandsPerAgent;
    return { a: a.agentId, b: b.agentId, differenceBbPer100: !elimination && differences.length ? mean(differences) : null, ci95: enough ? clusterInterval(differences) : null };
  }));
  return { experimentId: manifest.id, inference: manifest.config.inference, simulated: true, policy: manifest.config.eligibility.policy, design: manifest.design,
    plannedBlocks, ratedBlocks: validBlocks.length, excludedOrUnfinishedBlocks: plannedBlocks-validBlocks.length,
    terminal: rows.length === manifest.schedule.length && rows.every(r => ["complete","invalid"].includes(r.status)),
    uncertaintyUnit: elimination?"elimination-no-strength-intervals":rotations===6?"paired-six-rotation-block":"paired-two-rotation-block", intervalMethod: "conservative-student-t-95-on-block-means", intervalsAreSimultaneous: false,
    independenceAssumption: "Blocks must be independent. Shared seeds pair observations within a block; they do not make outcomes independent or equivalent. Temporal/provider correlation can invalidate intervals.",
    rankings: null, rankingWithheldReason: "Local mock evidence cannot establish live-agent rankings; sample thresholds alone are not a precision or power guarantee.",
    agents, pairedComparisons };
}

/** Operator-only report. No secrets/cards/hidden prompts appear in the output. */
export async function experimentReport(db: ArenaDb, id: string) {
  const store = new ExperimentStore(db), manifest = await store.manifest(id);
  const analysis = analyzeResults(manifest, await store.results(id));
  const { rows } = await db.execute<{ charged: string; held: string; recovered: string; requests: number; missing_audits: number }>(sql`SELECT coalesce(sum(r.settled_nano),0)::text AS charged,
    coalesce(sum(CASE WHEN r.settled_nano IS NULL THEN r.reserved_nano ELSE 0 END),0)::text AS held,
    coalesce(sum(CASE WHEN r.cost_kind='recovered' THEN r.settled_nano ELSE 0 END),0)::text AS recovered,
    count(*)::int AS requests,count(*) FILTER (WHERE r.decision_record IS NULL)::int AS missing_audits
    FROM budget_requests r JOIN budget_sessions s ON s.id=r.session_id WHERE s.experiment_id=${id}`);
  const r = rows[0]!;
  return { ...analysis, accounting: { authorization: manifest.config.budget, chargedNano: Number(r.charged), heldNano: Number(r.held), recoveredNano: Number(r.recovered), requests: r.requests,
    missingDecisionAudits: r.missing_audits, unattributedOrInterruptedCostNano: Number(r.charged)-Math.round(analysis.agents.reduce((n,a) => n+a.accountedCostUsd,0)*1e9) } };
}
