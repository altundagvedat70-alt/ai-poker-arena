import { createHash } from "node:crypto";
import type { ActionIntent, ActionSource, AgentView } from "@arena/protocol";
import type { DecisionBudget } from "./budget";
import { isTransient, type ChatMessage, type ChatRequest, type ChatResult, type OpenRouterClient } from "./client";
import { ACTION_JSON_SCHEMA, buildMessages, legalLine, promptHash, promptSpec, type PokerMode } from "./prompt";
import { estimatePromptTokens, maxRequestCostUsd, worstCasePrices, type ModelConfig } from "./registry";
import type { AgentTelemetry, DecisionRecord } from "./telemetry";
import { fallbackIntent, parseModelOutput, resolveAction, type ModelAction } from "./validator";

export interface DecisionContext {
  tableId: string;
  handId: string;
  seat: number;
  stateVersion: number;
  turnId: string;
}

export interface AgentDecision {
  intent: ActionIntent;
  source: ActionSource;
  record: DecisionRecord;
  /** The key, credits or account cannot be used: the operator must act. */
  fatal: boolean;
}

export interface PokerAgentDeps {
  gameMode?: PokerMode;
  client: OpenRouterClient;
  budget: DecisionBudget;
  /** Infrastructure gate, checked for every attempt immediately before dispatch. */
  beforeDispatch?: () => Promise<void>;
  onInfrastructureFailure?: () => void;
  telemetry: AgentTelemetry;
  /** Whole-decision deadline, retries included. */
  timeoutMs: number;
  /** OpenRouter provider filter (plan decision D6: "deny"). */
  dataCollection: "deny" | "allow";
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const MAX_ATTEMPTS = 3;
/** A retry starts only if at least this share of the decision budget is left. */
const RETRY_MIN_REMAINING = 0.4;

/**
 * One seat's model. Stateless between decisions: each request carries the
 * neutral system prompt and the seat's current view only, so no agent can
 * see another's cards, and no conversation history carries across hands.
 * `decide` always resolves to a legal action and never throws.
 */
export class PokerAgent {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    readonly agentId: string,
    readonly model: ModelConfig,
    private readonly deps: PokerAgentDeps,
  ) {
    this.now = deps.now ?? (() => performance.now());
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async decide(view: AgentView, ctx: DecisionContext, outerSignal?: AbortSignal): Promise<AgentDecision> {
    const started = this.now();
    const deadline = started + this.deps.timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.deps.timeoutMs);
    const onOuterAbort = () => controller.abort();
    outerSignal?.addEventListener("abort", onOuterAbort);

    const messages: ChatMessage[] = buildMessages(view, this.deps.gameMode);
    const record = this.blankRecord(view, ctx, messages);
    let fatal = false;

    const finish = (intent: ActionIntent, source: ActionSource): AgentDecision => {
      clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
      record.finalIntent = intent;
      record.source = source;
      record.latencyMs = Math.round(this.now() - started);
      record.rated = (source === "model" || source === "corrected") && record.errorClass !== "model_mismatch";
      this.deps.telemetry.record(record);
      return { intent, source, record, fatal };
    };
    const fallback = (source: ActionSource, why: DecisionRecord["errorClass"]) => {
      if (why && record.errorClass !== "model_mismatch") record.errorClass = why;
      return finish(fallbackIntent(view.legal), source);
    };

    try {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const remaining = deadline - this.now();
        if (attempt > 1 && remaining < this.deps.timeoutMs * RETRY_MIN_REMAINING) break;
        if (controller.signal.aborted) return fallback("fallback_timeout", "timeout");

        const estimate = maxRequestCostUsd(this.model, estimatePromptTokens(messages));
        const reserved = await this.deps.budget.reserve(this.model.id, estimate, record.reservedUsd, `${ctx.turnId}:${this.agentId}:${attempt}`);
        if (!reserved.ok) {
          record.notes.push(`budget: ${reserved.reason} (estimate $${estimate.toFixed(5)}, remaining $${reserved.remainingUsd.toFixed(5)})`);
          // A retry that would push this decision over its cap is simply not sent.
          if (attempt > 1 && reserved.reason === "exceeds_per_decision_cap") break;
          return fallback("fallback_budget", "budget");
        }
        record.reservedUsd += estimate;
        record.attempts = attempt;

        await this.deps.beforeDispatch?.();
        if (controller.signal.aborted || outerSignal?.aborted) {
          await this.deps.budget.settle(reserved.reservation, { reportedUsd: 0 });
          return fallback("fallback_timeout", "timeout");
        }
        await this.deps.budget.authorizeDispatch?.(reserved.reservation);
        if (controller.signal.aborted || outerSignal?.aborted) return fallback("fallback_timeout", "timeout");
        const result = await this.deps.client.chat(this.request(messages, ctx), controller.signal);
        await this.settle(result, reserved.reservation, record);

        if (!result.ok) {
          record.errorClass = result.errorClass;
          record.notes.push(`attempt ${attempt}: ${result.message}`);
          if (result.errorClass === "insufficient_credits" || result.errorClass === "unauthorized" || result.errorClass === "forbidden") {
            fatal = true;
            return fallback("fallback_error", result.errorClass);
          }
          if (result.errorClass === "timeout") return fallback("fallback_timeout", "timeout");
          if (isTransient(result.errorClass) && attempt < MAX_ATTEMPTS) {
            const wait = result.retryAfterSec !== null ? result.retryAfterSec * 1000 : 250 + Math.random() * 250;
            if (this.now() + wait < deadline - this.deps.timeoutMs * RETRY_MIN_REMAINING) {
              await this.sleep(wait);
              continue;
            }
          }
          return fallback("fallback_error", result.errorClass);
        }

        if (record.rawContent === null) record.rawContent = result.content;
        record.reasoningText ??= result.reasoning;
        record.generationId ??= result.id;
        record.servedModel ??= result.servedModel;
        record.provider ??= result.provider;
        if (result.servedModel && !servedMatches(result.servedModel, this.model)) {
          record.errorClass = "model_mismatch";
          record.notes.push(`served by ${result.servedModel}, not ${this.model.id}`);
        }

        const parsed = parseModelOutput(result.content);
        let problem: string;
        let errorClass: DecisionRecord["errorClass"];
        if (parsed.ok) {
          record.parsed = parsed.action;
          record.publicRationale = parsed.action.public_rationale;
          const resolution = resolveAction(parsed.action, view.legal);
          if (resolution.legal) {
            record.notes.push(...resolution.notes);
            return finish(resolution.intent, resolution.corrected ? "corrected" : "model");
          }
          problem = resolution.reason;
          errorClass = "illegal";
        } else {
          const truncated = parsed.error === "empty" && result.finishReason === "length";
          problem = truncated ? "the reply was cut off before any answer" : `${parsed.error}: ${parsed.detail}`;
          errorClass = truncated ? "truncated" : parsed.error;
        }
        if (record.errorClass !== "model_mismatch") record.errorClass = errorClass;
        record.notes.push(`attempt ${attempt}: ${problem}`);
        // One repair attempt: tell the model what was wrong, nothing more.
        messages.push(
          { role: "assistant", content: result.content ?? "" },
          { role: "user", content: `Your previous answer was not usable: ${problem}. Reply with one JSON object choosing from: ${legalLine(view.legal)}` },
        );
        if (attempt >= 2) break;
      }
      return fallback("fallback_invalid", record.errorClass ?? "illegal");
    } catch (error) {
      // decide() must never throw: anything unexpected becomes a legal fallback.
      record.notes.push(`unexpected: ${(error as Error).name}`);
      if (this.deps.beforeDispatch) {
        fatal = true;
        record.rated = false;
        this.deps.onInfrastructureFailure?.();
      }
      return fallback("fallback_error", "malformed_response");
    }
  }

  private request(messages: ChatMessage[], ctx: DecisionContext): ChatRequest {
    const m = this.model;
    return {
      model: m.id,
      messages,
      response_format: { type: "json_schema", json_schema: { name: "poker_action", strict: true, schema: ACTION_JSON_SCHEMA } },
      plugins: [{ id: "response-healing" }],
      provider: { require_parameters: true, allow_fallbacks: true, data_collection: this.deps.dataCollection },
      ...(m.reasoning.supported
        ? {
            reasoning: {
              // Returned (not excluded) so the owner can review it: reasoning tokens are billed either way.
              exclude: false,
              ...(m.reasoning.effort ? { effort: m.reasoning.effort } : {}),
              ...(m.reasoning.maxTokens !== undefined ? { max_tokens: m.reasoning.maxTokens } : {}),
            },
          }
        : {}),
      max_tokens: m.maxTokens,
      ...(m.temperature !== undefined ? { temperature: m.temperature } : {}),
      // Abuse isolation per table seat; carries no identity.
      user: createHash("sha256").update(`${ctx.tableId}:${ctx.seat}`).digest("hex").slice(0, 32),
    };
  }

  private async settle(result: ChatResult, reservation: Parameters<DecisionBudget["settle"]>[0], record: DecisionRecord): Promise<void> {
    const usage = result.usage;
    const prices = worstCasePrices(this.model, usage?.prompt_tokens ?? 0);
    const estimated =
      usage && (usage.prompt_tokens !== undefined || usage.completion_tokens !== undefined)
        ? (usage.prompt_tokens ?? 0) * this.model.pricing.prompt + (usage.completion_tokens ?? 0) * prices.completion + prices.request
        : null;
    await this.deps.budget.settle(reservation, { reportedUsd: usage?.cost ?? null, estimatedUsd: estimated });
    if (usage) {
      record.promptTokens = (record.promptTokens ?? 0) + (usage.prompt_tokens ?? 0);
      record.completionTokens = (record.completionTokens ?? 0) + (usage.completion_tokens ?? 0);
      record.reasoningTokens = (record.reasoningTokens ?? 0) + (usage.completion_tokens_details?.reasoning_tokens ?? 0);
      record.cachedTokens = (record.cachedTokens ?? 0) + (usage.prompt_tokens_details?.cached_tokens ?? 0);
      if (typeof usage.cost === "number") record.reportedCostUsd = (record.reportedCostUsd ?? 0) + usage.cost;
    }
    if (estimated !== null) record.estimatedCostUsd = (record.estimatedCostUsd ?? 0) + estimated;
  }

  private blankRecord(view: AgentView, ctx: DecisionContext, messages: ChatMessage[]): DecisionRecord {
    return {
      modelId: this.model.id,
      agentId: this.agentId,
      tableId: ctx.tableId,
      handId: ctx.handId,
      seat: ctx.seat,
      street: view.street,
      stateVersion: ctx.stateVersion,
      turnId: ctx.turnId,
      promptVersion: promptSpec(this.deps.gameMode).version,
      promptHash: promptHash(messages),
      rawContent: null,
      parsed: null as ModelAction | null,
      finalIntent: { kind: "fold" },
      source: "fallback_error",
      errorClass: null,
      notes: [],
      attempts: 0,
      latencyMs: 0,
      promptTokens: null,
      completionTokens: null,
      reasoningTokens: null,
      cachedTokens: null,
      reservedUsd: 0,
      reportedCostUsd: null,
      estimatedCostUsd: null,
      generationId: null,
      servedModel: null,
      provider: null,
      rated: false,
      publicRationale: "",
      reasoningText: null,
    };
  }
}

/** OpenRouter reports the canonical slug (dated) or the plain ID of the model that served. */
function servedMatches(served: string, model: ModelConfig): boolean {
  return served === model.id || served === model.canonicalSlug || served.startsWith(`${model.id}-`) || served.startsWith(`${model.id}:`);
}
