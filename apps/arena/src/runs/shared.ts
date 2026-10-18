import { OpenRouterClient, buildMessages, estimatePromptTokens, maxRequestCostUsd, type ModelConfig } from "@arena/ai";
import { projectForAgent } from "@arena/projector";
import type { AgentView } from "@arena/protocol";
import { TableActor } from "../table/TableActor";
import { FakeScheduler } from "../table/scheduler";
import { DEFAULT_TABLE_CONFIG } from "../table/types";

/*
 * Pieces shared by the CLI runner and the arena server: limits, cost
 * estimates and the outbound-prompt information check.
 */

/** Limits from the M2 brief. */
export const LIMITS = { budgetUsd: 5, maxPerDecisionUsd: 0.02, decisionTimeoutMs: 30_000, maxHands: 100 } as const;
/** Worst case per decision: first try, one transient retry, one repair. */
export const MAX_ATTEMPTS = 3;
/** AI decisions per six-handed hand, from the first live run (215 in 20 hands). */
export const DECISIONS_PER_HAND = 11;

/** A representative decision prompt: a dealt hand from a local table, no network. */
export function sampleView(seats: readonly ModelConfig[]): AgentView {
  const scheduler = new FakeScheduler();
  const actor = new TableActor({ ...DEFAULT_TABLE_CONFIG, tableId: "estimate", name: "estimate" }, { scheduler });
  seats.forEach((m, seat) => actor.setSeatPolicy(seat, { refill: { kind: "ai", agentId: `a${seat}`, modelId: m.id, label: m.label } }));
  actor.start();
  const view = projectForAgent(actor.projectionSource(), actor.openTurn!.seat);
  actor.stop();
  return view;
}

/** The conservative prompt size used for cost checks: twice a preflop prompt (later streets carry more history). */
export function estimatePromptSize(seats: readonly ModelConfig[]): number {
  return estimatePromptTokens(buildMessages(sampleView(seats))) * 2;
}

export interface SeatEstimate {
  model: ModelConfig;
  promptTokens: number;
  /** The most one request can cost. */
  perRequest: number;
  /** The most one decision can cost: every attempt, within the per-decision cap. */
  perDecisionWorst: number;
  /** A typical decision: the prompt plus ~300 completion tokens (JSON + modest reasoning). */
  typical: number;
}

export function estimates(seats: readonly ModelConfig[], maxPerDecisionUsd: number = LIMITS.maxPerDecisionUsd): SeatEstimate[] {
  const promptTokens = estimatePromptSize(seats);
  return seats.map((m) => {
    const perRequest = maxRequestCostUsd(m, promptTokens);
    const completion = Math.max(m.pricing.completion, m.pricing.internalReasoning ?? 0);
    const typical = promptTokens * m.pricing.prompt + Math.min(300, m.maxTokens) * completion;
    return { model: m, promptTokens, perRequest, perDecisionWorst: Math.min(perRequest * MAX_ATTEMPTS, maxPerDecisionUsd), typical };
  });
}

/** Typical and worst-case cost of a table run of `hands` hands (AI seats share the table's decisions evenly). */
export function runEstimate(seats: readonly ModelConfig[], hands: number, maxPerDecisionUsd: number = LIMITS.maxPerDecisionUsd): { typicalUsd: number; worstCaseUsd: number } {
  const rows = estimates(seats, maxPerDecisionUsd);
  const perDecisionTypical = rows.reduce((a, r) => a + r.typical, 0) / rows.length;
  const perDecisionWorst = rows.reduce((a, r) => a + r.perDecisionWorst, 0) / rows.length;
  return { typicalUsd: perDecisionTypical * DECISIONS_PER_HAND * hands, worstCaseUsd: perDecisionWorst * DECISIONS_PER_HAND * hands };
}

/**
 * Information check: no payload a model receives may contain another seat's
 * hidden hole cards. Card tokens are matched exactly in the agent view (as
 * JSON strings) and in the outgoing prompt text (as whitespace-separated
 * tokens), against the hidden cards of every other seat at that moment.
 */
export class InformationCheck {
  viewsChecked = 0;
  promptsChecked = 0;
  readonly leaks: string[] = [];

  constructor(private readonly actor: TableActor) {}

  private forbiddenFor(seat: number): Set<string> {
    const forbidden = new Set<string>();
    for (const s of this.actor.projectionSource().seats) {
      if (s.seat !== seat && s.dealtIn && s.holeCards && !s.shownCards) for (const c of s.holeCards) forbidden.add(c);
    }
    return forbidden;
  }

  view(seat: number, view: AgentView): void {
    this.viewsChecked++;
    const json = JSON.stringify(view);
    for (const card of this.forbiddenFor(seat)) if (json.includes(`"${card}"`)) this.leaks.push(`view for seat ${seat} contains ${card}`);
  }

  /** Called with every request sent to OpenRouter; the acting seat is the actor's open turn. */
  prompt(messages: { role: string; content: string }[]): void {
    const seat = this.actor.openTurn?.seat;
    if (seat === undefined) {
      this.leaks.push("a request was sent with no open turn");
      return;
    }
    this.promptsChecked++;
    const forbidden = this.forbiddenFor(seat);
    for (const m of messages) {
      if (m.role !== "user" && m.role !== "system") continue;
      for (const token of m.content.split(/[\s,;:()]+/)) if (forbidden.has(token)) this.leaks.push(`prompt for seat ${seat} contains ${token}`);
    }
  }
}

/** The real client, with every outgoing prompt passed through the information check first. */
export class CheckedClient extends OpenRouterClient {
  constructor(
    options: ConstructorParameters<typeof OpenRouterClient>[0],
    private readonly check: InformationCheck,
  ) {
    super(options);
  }

  override chat(...args: Parameters<OpenRouterClient["chat"]>): ReturnType<OpenRouterClient["chat"]> {
    this.check.prompt(args[0].messages);
    return super.chat(...args);
  }
}
