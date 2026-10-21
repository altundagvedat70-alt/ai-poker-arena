import { digest, fallbackIntent, type AgentDecision, type AgentTelemetry, type DecisionContext, type DecisionRecord } from "@arena/ai";
import { AgentViewSchema, type ActionIntent, type ActionSource, type AgentView } from "@arena/protocol";
import { decide, HUNTER_POLICY, HUNTER_POLICY_VERSION, type HunterDiagnostics, type HunterParameters } from "./policy";

/** Pseudo model ID recorded on seat sessions and decisions; it names the policy, never a provider. */
export const HUNTER_MODEL_ID = `local/${HUNTER_POLICY_VERSION}` as const;
/** The decision audit's analogue of an LLM prompt hash: the digest of the exact authorized snapshot. */
export const snapshotDigest = (view: AgentView): string => digest(["hunter-snapshot-v1", view]);

/** What a Hunter decision records in `ai_decisions.parsed`. Operator-only; never shown to agents or spectators. */
export interface HunterRecord {
  policy: { name: typeof HUNTER_POLICY; version: typeof HUNTER_POLICY_VERSION; configHash: string };
  snapshot: string;
  intent: ActionIntent;
  diagnostics: HunterDiagnostics;
}

export interface HunterAgentDeps {
  telemetry: AgentTelemetry;
  /** Whole-decision deadline (the experiment's agent timeout). */
  timeoutMs: number;
  /** Digest of this agent's immutable configuration entry. */
  configHash: string;
  now?: () => number;
}

/**
 * The Hunter as a DecisionMaker. It receives only the frozen, projector-built AgentView (with tournament
 * context when the format provides it), sends no request anywhere and reserves no budget. Like
 * PokerAgent it always resolves to a legal intent and never throws.
 */
export class HunterAgent {
  readonly modelId = HUNTER_MODEL_ID;
  private readonly now: () => number;

  constructor(readonly agentId: string, readonly parameters: Readonly<HunterParameters>, private readonly deps: HunterAgentDeps) {
    this.now = deps.now ?? (() => performance.now());
  }

  async decide(view: AgentView, ctx: DecisionContext, signal?: AbortSignal): Promise<AgentDecision> {
    const started = this.now();
    const record: DecisionRecord = {
      modelId: HUNTER_MODEL_ID, agentId: this.agentId, tableId: ctx.tableId, handId: ctx.handId, seat: ctx.seat, street: view.street,
      stateVersion: ctx.stateVersion, turnId: ctx.turnId, promptVersion: HUNTER_POLICY_VERSION, promptHash: "", rawContent: null, parsed: null,
      finalIntent: { kind: "fold" }, source: "fallback_error", errorClass: null, notes: [], attempts: 0, latencyMs: 0,
      promptTokens: null, completionTokens: null, reasoningTokens: null, cachedTokens: null, reservedUsd: 0, reportedCostUsd: null, estimatedCostUsd: null,
      generationId: null, servedModel: null, provider: "local", rated: false, publicRationale: "", reasoningText: null,
    };
    const finish = (intent: ActionIntent, source: ActionSource, errorClass: DecisionRecord["errorClass"]): AgentDecision => {
      record.finalIntent = intent; record.source = source; record.errorClass = errorClass;
      record.latencyMs = Math.round(this.now() - started);
      record.rated = source === "model";
      this.deps.telemetry.record(record);
      return { intent, source, record, fatal: false };
    };
    if (signal?.aborted) return finish(fallbackIntent(view.legal), "fallback_timeout", "timeout");
    let snapshot: AgentView;
    try { snapshot = AgentViewSchema.parse(view); }
    catch { return finish(fallbackIntent(view.legal), "fallback_error", "invalid_schema"); }
    record.promptHash = snapshotDigest(snapshot);
    let result: ReturnType<typeof decide>;
    try { result = decide(snapshot, this.parameters); }
    catch { record.notes.push("policy raised an error"); return finish(fallbackIntent(view.legal), "fallback_error", "illegal"); }
    record.parsed = { policy: { name: HUNTER_POLICY, version: HUNTER_POLICY_VERSION, configHash: this.deps.configHash }, snapshot: record.promptHash, intent: result.intent, diagnostics: result.diagnostics } satisfies HunterRecord;
    // A decision that finished after its deadline (or after the table stopped asking) is not the policy's.
    if (signal?.aborted || this.now() - started > this.deps.timeoutMs) return finish(fallbackIntent(view.legal), "fallback_timeout", "timeout");
    return finish(result.intent, result.corrected ? "corrected" : "model", null);
  }
}
