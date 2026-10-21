import { fallbackIntent, type AgentDecision, type DecisionContext } from "@arena/ai";
import { projectForAgent } from "@arena/projector";
import type { AgentView } from "@arena/protocol";
import type { TableActor } from "../table/TableActor";
import type { Scheduler } from "../table/scheduler";
import type { OccupantSpec, TurnNotice } from "../table/types";

/** Anything that decides like a PokerAgent (always resolves to a legal action). */
export interface DecisionMaker {
  decide(view: AgentView, ctx: DecisionContext, signal?: AbortSignal): Promise<AgentDecision>;
}

export interface AgentManagerOptions {
  actor: TableActor;
  scheduler: Scheduler;
  /** The agent for an AI occupant. Throwing (unknown agent) yields a fallback action. */
  agentFor: (occupant: Extract<OccupantSpec, { kind: "ai" }>) => DecisionMaker;
  /** Hold a decision until this long after the turn began, so spectators can follow fast models. */
  minThinkDisplayMs: number;
  /**
   * Adds authorized context to each decision snapshot (tournament play). It must return a complete view;
   * throwing fails the decision closed: nothing is dispatched and `onViewFailure` is called.
   */
  prepareView?: (view: AgentView) => AgentView;
  onViewFailure?: () => void;
  /** Called after each decision is applied (or dropped). */
  onDecision?: (decision: AgentDecision, outcome: "applied" | "stale" | "rejected") => void;
}

/**
 * Runs the AI seats of one table.
 *
 * On each AI turn it snapshots the seat's AgentView (built by the projector,
 * so it holds only that seat's cards and public information), asks the
 * seat's PokerAgent for a decision asynchronously, and submits the result
 * through the actor's normal, validated path. Agents never touch game state.
 * A table cannot freeze on a model: the agent always returns a legal action
 * within its timeout, and the actor's own turn timer is the backstop.
 */
export class AgentManager {
  private readonly inFlight = new Map<string, AbortController>();
  private unsubscribe: (() => void) | null = null;
  private budgetPauseRequested = false;
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly options: AgentManagerOptions) {}

  start(): void {
    this.unsubscribe = this.options.actor.subscribe({ turn: (notice) => this.onTurn(notice) });
  }

  stop(): void {
    this.unsubscribe?.();
    for (const c of this.inFlight.values()) c.abort();
    this.inFlight.clear();
  }

  /** Resolves when every decision started so far has been applied or dropped. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  private onTurn(notice: TurnNotice): void {
    if (notice.occupant.kind !== "ai") return;
    // Snapshot now, inside the turn: the view must describe this exact turn.
    let view = projectForAgent(this.options.actor.projectionSource(), notice.seat);
    if (this.options.prepareView) {
      try { view = this.options.prepareView(view); }
      catch { this.options.onViewFailure?.(); return; }
    }
    const startedAt = this.options.scheduler.now();
    const controller = new AbortController();
    this.inFlight.set(notice.turnId, controller);
    const work = this.run(notice, view, startedAt, controller).finally(() => {
      this.inFlight.delete(notice.turnId);
      this.pending.delete(work);
    });
    this.pending.add(work);
  }

  private async run(notice: TurnNotice, view: AgentView, startedAt: number, controller: AbortController): Promise<void> {
    // Leave the actor's transition before doing anything (no reentrant commands).
    await Promise.resolve();
    const occupant = notice.occupant as Extract<OccupantSpec, { kind: "ai" }>;
    let decision: AgentDecision | null = null;
    try {
      decision = await this.options
        .agentFor(occupant)
        .decide(view, { tableId: notice.tableId, handId: notice.handId, seat: notice.seat, stateVersion: notice.stateVersion, turnId: notice.turnId }, controller.signal);
    } catch {
      // No agent for this occupant (misconfiguration): play the fallback rather than stall.
    }

    const wait = startedAt + this.options.minThinkDisplayMs - this.options.scheduler.now();
    if (wait > 0) await new Promise<void>((resolve) => this.options.scheduler.setTimeout(resolve, wait));

    const actor = this.options.actor;
    if (actor.openTurn?.turnId !== notice.turnId) {
      // The actor already acted for the seat (timeout) or the table stopped.
      if (decision) this.options.onDecision?.(decision, "stale");
      return;
    }
    const intent = decision?.intent ?? fallbackIntent(notice.legal);
    const source = decision?.source ?? "fallback_error";
    let result = actor.submitAction(notice.seat, intent, { source, turnId: notice.turnId });
    if (!result.ok && result.reason === "ILLEGAL") {
      // Defence in depth: the validator checked legality against the same set.
      result = actor.submitAction(notice.seat, fallbackIntent(notice.legal), { source: "fallback_invalid", turnId: notice.turnId });
    }
    if (decision) this.options.onDecision?.(decision, result.ok ? "applied" : "rejected");

    if (decision?.fatal) {
      actor.pause("model provider refused the request (credits, key or permissions)");
    } else if (decision?.source === "fallback_budget" && !this.budgetPauseRequested) {
      this.budgetPauseRequested = true;
      actor.pause("AI budget exhausted");
    }
  }
}
