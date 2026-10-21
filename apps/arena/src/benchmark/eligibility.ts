import { canonical, digest, type DecisionRecord, type ExperimentAgent } from "@arena/ai";
import type { ActionIntent } from "@arena/protocol";

export type DecisionCategory = "valid-model" | "valid-local" | "corrected" | "provider-mismatch" | "provider-unverified" | "timeout" | "fallback" | "invalid";
/** What a stored decision says about itself. The local-policy fields are optional for LLM callers. */
export type DecisionFacts = Pick<DecisionRecord, "source" | "errorClass" | "servedModel"> & { promptVersion?: string; promptHash?: string; parsed?: unknown; finalIntent?: ActionIntent; latencyMs?: number | null };

export function decisionCategory(d: DecisionFacts, agent: ExperimentAgent, limits?: { timeoutMs: number }): DecisionCategory {
  if (agent.kind === "local") return localCategory(d, agent, limits);
  if (d.errorClass === "model_mismatch" || (d.servedModel !== null && ![agent.model.id, agent.model.canonicalSlug].includes(d.servedModel))) return "provider-mismatch";
  if (d.source === "fallback_timeout" || d.errorClass === "timeout") return "timeout";
  if (d.source.startsWith("fallback") || d.source === "auto") return "fallback";
  if (d.source === "corrected") return "corrected";
  if (!d.servedModel) return "provider-unverified";
  return d.source === "model" && d.errorClass === null ? "valid-model" : "invalid";
}

/**
 * A local-policy decision is `valid-local` only if all of these hold; the timeout, fallback and correction
 * categories are the same as for LLM entrants, and anything else is `invalid` (an integrity failure):
 *  - the decision names this entrant's immutable policy (name, version, configuration digest);
 *  - it recorded the digest of the authorized snapshot it read (the audit rebuilds and compares it);
 *  - it finished within the deadline, from the policy itself, with no error and no provider;
 *  - the action it executed is exactly the action it recorded (legal and uncorrected: `model` source).
 */
function localCategory(d: DecisionFacts, agent: Extract<ExperimentAgent, { kind: "local" }>, limits?: { timeoutMs: number }): DecisionCategory {
  if (d.source === "fallback_timeout" || d.errorClass === "timeout") return "timeout";
  if (d.source.startsWith("fallback") || d.source === "auto") return "fallback";
  if (d.source === "corrected") return "corrected";
  const r = d.parsed as { policy?: { name?: string; version?: string; configHash?: string }; snapshot?: unknown; intent?: unknown } | null | undefined;
  const valid = d.source === "model" && d.errorClass === null && d.servedModel === null
    && d.promptVersion === agent.policy.version
    && r?.policy?.name === agent.policy.name && r.policy.version === agent.policy.version && r.policy.configHash === digest(agent)
    && typeof r.snapshot === "string" && /^[0-9a-f]{64}$/.test(r.snapshot) && r.snapshot === d.promptHash
    && d.finalIntent !== undefined && canonical(r.intent) === canonical(d.finalIntent)
    && (limits === undefined || (typeof d.latencyMs === "number" && d.latencyMs <= limits.timeoutMs));
  return valid ? "valid-local" : "invalid";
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
  reasons.push(...facts.categories.filter(c => c !== "valid-model" && c !== "valid-local"));
  return [...new Set(reasons)];
}
