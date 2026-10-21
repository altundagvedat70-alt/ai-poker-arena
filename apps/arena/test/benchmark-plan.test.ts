
import { agentIdentity } from "@arena/ai";import { describe, expect, it } from "vitest";
import { verifySeedCommitment } from "@arena/engine-adapter";
import { PROMPT_VERSION } from "@arena/ai";
import { blockSeed, canonical, digest, planExperiment, verifyManifest } from "../src/benchmark/plan";
import { decisionCategory, ratedEligibility } from "../src/benchmark/eligibility";
import { clusterInterval, analyzeResults, type ResultRow } from "../src/benchmark/statistics";
import { assertExperimentVersions } from "../src/benchmark/versions";
import { benchmarkConfig, MASTER } from "./benchmark-helpers";

describe("immutable experiment planning and strict rating", () => {
  it("reproduces exact schedules, IDs and commitments; rotates every agent through every seat", () => {
    const config = benchmarkConfig({ blocks: 3 }), a = planExperiment(config, MASTER), b = planExperiment(JSON.parse(canonical(config)), MASTER);
    expect(canonical(a)).toBe(canonical(b)); expect(a.schedule).toHaveLength(18);
    for (let block=0; block<3; block++) for (const agent of config.agents) expect(a.schedule.filter(t => t.block === block).map(t => t.seats.indexOf(agent.id)).sort()).toEqual([0,1,2,3,4,5]);
    for (const t of a.schedule) expect(verifySeedCommitment(blockSeed(MASTER,t.block,a.id),t.handId,t.commitment)).toBe(true);
    expect(new Set(a.schedule.filter(t => t.block===0).map(t => t.commitment)).size).toBe(6);
    expect(blockSeed(MASTER,0,a.id)).not.toBe(blockSeed(MASTER,1,a.id));
    const other = planExperiment({...config,name:"different experiment"},MASTER);
    expect(blockSeed(MASTER,0,a.id)).not.toBe(blockSeed(MASTER,0,other.id));
    expect(JSON.stringify(a)).not.toContain(MASTER);
    expect(() => { (a.config.agents[0] as Extract<typeof a.config.agents[number], { kind: "llm" }>).model.maxTokens++; }).toThrow();
    expect(() => verifyManifest({ ...a, name: "changed" },MASTER)).toThrow();
    expect(planExperiment(config,"33".repeat(32)).id).not.toBe(a.id);
  });
  it("rejects unsupported rules, duplicate identities, weak seeds, mutable policies and changed versions", () => {
    const c = benchmarkConfig();
    expect(() => planExperiment(c,"weak")).toThrow();
    expect(() => planExperiment({ ...c, agents: c.agents.map(() => c.agents[0]) },MASTER)).toThrow();
    expect(() => planExperiment({ ...c, inference: "live" },MASTER)).toThrow();
    expect(() => planExperiment({ ...c, rules: { ...c.rules, variant: "omaha" } },MASTER)).toThrow();
    expect(() => planExperiment({ ...c, agents: c.agents.map(a => ({ ...a, promptVersion: `${PROMPT_VERSION}-changed` })) },MASTER)).toThrow();
    expect(() => assertExperimentVersions({ ...c.versions, engineDigest: "00".repeat(32) })).toThrow(/Incompatible/);
  });
  it("distinguishes corrected, mismatched, unverified, timeout, fallback and valid decisions", () => {
    const agent = benchmarkConfig().agents[0]!;
    const d = { source: "model" as const, errorClass: null, servedModel: agent.model.id };
    expect(decisionCategory(d,agent)).toBe("valid-model");
    expect(decisionCategory({ ...d, source: "corrected" },agent)).toBe("corrected");
    expect(decisionCategory({ ...d, servedModel: `${agent.model.id}-different-version` },agent)).toBe("provider-mismatch");
    expect(decisionCategory({ ...d, servedModel: null },agent)).toBe("provider-unverified");
    expect(decisionCategory({ ...d, source: "fallback_timeout" },agent)).toBe("timeout");
    expect(decisionCategory({ ...d, source: "fallback_error" },agent)).toBe("fallback");
    const good = { recordingComplete: true, replayVerified: true, human: false, configurationMatches: true, categories: ["valid-model" as const], unmatchedActions: 0, conserved: true };
    expect(ratedEligibility(good)).toEqual([]);
    expect(ratedEligibility({ ...good, human: true, recordingComplete: false, categories: ["corrected","provider-mismatch","timeout","fallback"] })).toEqual(["incomplete-recording","human-participation","corrected","provider-mismatch","timeout","fallback"]);
    expect(ratedEligibility({ ...good, configurationMatches: false, replayVerified: false, unmatchedActions: 1, conserved: false })).toEqual(["replay-unverified","configuration-mismatch","chip-conservation","unmatched-actions"]);
  });
});

describe("paired-block statistical calculations", () => {
  function synthetic(blocks: number) {
    const manifest = planExperiment(benchmarkConfig({ blocks }),MASTER);
    const rows: ResultRow[] = manifest.schedule.map(t => ({ index: t.index, block: t.block, status: "complete", result: { version: 1, status: "complete", handId: t.handId, rated: true, reasons: [],
      participants: t.seats.map((id,seat) => ({ agentId: id, configHash: digest(manifest.config.agents.find(a => a.id === id)), modelId: agentIdentity(manifest.config.agents.find(a => a.id === id)!).modelId, seat, sessionId: `${t.index}/${seat}`, net: id === "agent-0" ? t.block*100 : id === "agent-1" ? -t.block*100 : 0,
        flags: { seat, vpip: true, pfr: false, sawFlop: true, wentToShowdown: true, wonAtShowdown: id === "agent-0", postflop: { bets: 2, raises: 1, calls: 2, checks: 1, folds: 0 } } })),
      decisions: t.seats.map(id => ({ agentId: id, configHash: digest(manifest.config.agents.find(a => a.id === id)), category: "valid-model", source: "model", latencyMs: 50, accountedNano: 1000000, reportedNano: 1000000, estimatedNano: null })) } }));
    return { manifest, rows };
  }
  it("matches a hand-calculated clustered interval and does not shrink it by counting paired legs independently", () => {
    const interval = clusterInterval([100,200,300])!;
    expect(interval[0]).toBeCloseTo(200-4.303*100/Math.sqrt(3),10);
    expect(interval[1]).toBeCloseTo(200+4.303*100/Math.sqrt(3),10);
    expect(clusterInterval([100])).toBeNull();
    expect(clusterInterval([100,100,100])).toEqual([100,100]);
    const { manifest, rows } = synthetic(30), report = analyzeResults(manifest,rows);
    const a = report.agents[0]!;
    expect(a).toMatchObject({ hands: 180, netChips: 261000, bbPer100: 1450, vpip: 1, pfr: 0, aggressionFactor: 1.5, aggressionFrequency: .6, sawFlop: 1, wentToShowdown: 1, wonAtShowdown: 1, costPerDecisionUsd: .001, costPer100HandsUsd: .1, fallbackRate: 0, correctionRate: 0 });
    expect(a.ci95BbPer100).toEqual(clusterInterval(Array.from({ length: 30 },(_,i) => i*100)));
    expect(a.latency).toEqual({meanMs:50,p50Ms:50,p95Ms:50});
    expect(report.pairedComparisons[0]!.differenceBbPer100).toBe(2900);
    expect(report.pairedComparisons[0]!.ci95).toEqual(clusterInterval(Array.from({ length: 30 },(_,i) => i*200)));
    expect(report.rankings).toBeNull();
  });
  it("withholds uncertainty on insufficient samples, rejects duplicates and excludes an entire contaminated block", () => {
    const { manifest, rows } = synthetic(2);
    expect(analyzeResults(manifest,rows).agents[0]!.ci95BbPer100).toBeNull();
    rows[0]!.result!.rated = false; rows[0]!.result!.reasons = ["fallback"];
    const ds = rows[0]!.result!.decisions;
    ds[0] = { ...ds[0]!, category: "fallback", source: "fallback_error" };
    const report = analyzeResults(manifest,rows);
    expect(report.ratedBlocks).toBe(1); expect(report.agents[0]!.hands).toBe(6);
    expect(report.agents[0]!.fallbackRate).toBe(1/12); expect(report.agents[0]!.decisions).toBe(12);
    expect(report.agents[0]!.accountedCostUsd).toBe(.012);
    expect(() => analyzeResults(manifest,[...rows,rows[0]!])).toThrow(/duplicate/);
    expect(analyzeResults(manifest,rows.slice(0,11)).ratedBlocks).toBe(0);
  });
});
