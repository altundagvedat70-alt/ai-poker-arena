import type { DecisionRecord } from "@arena/ai";
import type { ExperimentConfig } from "./plan";

export type DecisionCategory = "valid-model" | "corrected" | "provider-mismatch" | "provider-unverified" | "timeout" | "fallback" | "invalid";
export function decisionCategory(d: Pick<DecisionRecord, "source" | "errorClass" | "servedModel">, agent: ExperimentConfig["agents"][number]): DecisionCategory {
  if (d.errorClass === "model_mismatch" || (d.servedModel !== null && ![agent.model.id, agent.model.canonicalSlug].includes(d.servedModel))) return "provider-mismatch";
  if (d.source === "fallback_timeout" || d.errorClass === "timeout") return "timeout";
  if (d.source.startsWith("fallback") || d.source === "auto") return "fallback";
  if (d.source === "corrected") return "corrected";
  if (!d.servedModel) return "provider-unverified";
  return d.source === "model" && d.errorClass === null ? "valid-model" : "invalid";
}

/** Strict policy: any compromised action contaminates the whole paired block. */
export function ratedEligibility(facts: { recordingComplete: boolean; replayVerified: boolean; human: boolean; configurationMatches: boolean; categories: DecisionCategory[]; unmatchedActions: number; conserved: boolean }): string[] {
  const reasons: string[] = [];
  if (!facts.recordingComplete) reasons.push("incomplete-recording");
  if (!facts.replayVerified) reasons.push("replay-unverified");
  if (facts.human) reasons.push("human-participation");
  if (!facts.configurationMatches) reasons.push("configuration-mismatch");
  if (!facts.conserved) reasons.push("chip-conservation");
  if (facts.unmatchedActions) reasons.push("unmatched-actions");
  reasons.push(...facts.categories.filter(c => c !== "valid-model"));
  return [...new Set(reasons)];
}
