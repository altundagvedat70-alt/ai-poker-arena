import { resolve } from "node:path";
import { AgentTelemetry, BudgetManager, pokerAgentConfigHash, type AgentDecision, type DecisionBudget, type ModelConfig, type ResolvedLineup } from "@arena/ai";
import { startMockOpenRouter, type MockOpenRouter } from "@arena/mock-openrouter";
import { projectForAgent, projectForSpectator, visibleTo } from "@arena/projector";
import type { DecisionInsight, DecisionSummary, EventEnvelope, HandResult, RosterEntry, RunInfo, RunMode, RunPhase, SpectatorView } from "@arena/protocol";
import type { ArenaDb } from "@arena/db";
import { AgentManager } from "../agents/AgentManager";
import { HandRecorder } from "../recording/HandRecorder";
import { listHands } from "./history";
import type { TableLease } from "./ownership";
import { buildRoster } from "../agents/roster";
import { RunStatusReporter, statusFileWriter, type RunStatusSnapshot } from "../runs/RunStatus";
import { CheckedClient, InformationCheck, LIMITS } from "../runs/shared";
import { PostgresBudget } from "../accounting/PostgresBudget";
import { TableActor } from "../table/TableActor";
import { RealScheduler } from "../table/scheduler";
import { DEFAULT_TABLE_CONFIG } from "../table/types";

/*
 * One AI table run behind the arena server: the M1 TableActor, the M2
 * agents and budget, and the run status reporter, wired exactly as the CLI
 * runner wires them. The session only adds operator controls (pause, resume
 * and stop, all at hand boundaries) and hands spectator-safe output to its
 * listener: public events with the spectator projection, decision timing
 * and cost, run status and completed-hand results.
 *
 * Practice mode plays the same engine and pipeline against a local mock of
 * OpenRouter (random legal actions, no cost). Live mode calls OpenRouter.
 */

export interface SessionListener {
  /** A public event; `view` is the table after its transition, on the transition's last event only. */
  event(env: EventEnvelope, view: SpectatorView | null): void;
  decision(summary: DecisionSummary): void;
  status(snapshot: RunStatusSnapshot): void;
  run(info: RunInfo): void;
  handResult(result: HandResult): void;
  /** A transition's events were published (players' private views refresh here). */
  transition?(): void;
  /** One AI decision with its rationale and reasoning text: private, for the owner's insight channel only. */
  insight?(insight: DecisionInsight): void;
}

export interface SessionOptions {
  /** Programmatic heads-up cash mode. Public six-seat controls keep their existing default. */
  playerCount?: 2 | 6;
  runId: string;
  mode: RunMode;
  hands: number;
  sessionCapUsd: number;
  /** The AI lineup, resolved and frozen when the session is created. */
  lineup: ResolvedLineup;
  /** Live: the persistent budget ledger. Practice uses an in-memory budget. */
  ledgerPath: string;
  /** Live only. */
  apiKey?: string;
  /** Dependency injection for local mock inference in reliability tests. */
  inferenceBaseUrl?: string;
  /** Where the run status file is written (`<runId>.status.json`); omit to skip. */
  statusDir?: string;
  /** Spectator pacing: hold fast decisions this long, and pause between hands. */
  minThinkDisplayMs: number;
  interHandMs: number;
  /** Practice only: mock decision latency, for a watchable table. */
  practiceLatencyMs?: number;
  /** Persist hands, events, seat sessions and decisions (the M1 HandRecorder). */
  db?: ArenaDb;
  /** Ownership lease: fences every write and keys the recorded table (M4). */
  lease?: TableLease;
  /** A human's decision time per turn (default 20 s). */
  humanActionMs?: number;
  /** A disconnected human is sat out at the first hand boundary after this. */
  disconnectGraceMs?: number;
}

export interface PersistenceReport {
  enabled: boolean;
  writeErrors: number;
  /** Set when the run finished: completed hands stored for this run, and how many conserve chips. */
  storedHands: number | null;
  conservedHands: number | null;
}

export function rosterEntry(model: ModelConfig, seat: number): RosterEntry {
  const r = model.reasoning;
  const reasoning = !r.supported ? "none" : r.maxTokens !== undefined ? `budget ${r.maxTokens} tokens` : r.effort ? `effort ${r.effort}` : "provider default";
  return {
    seat,
    modelId: model.id,
    label: model.label,
    family: model.family,
    reasoning,
    pricePerMTok: { input: Math.round(model.pricing.prompt * 1e6 * 1e4) / 1e4, output: Math.round(model.pricing.completion * 1e6 * 1e4) / 1e4 },
    maxTokens: model.maxTokens,
  };
}

export class ArenaSession {
  readonly actor: TableActor;
  readonly info: InformationCheck;
  private readonly telemetry = new AgentTelemetry();
  private readonly budget: DecisionBudget;
  private readonly agentConfigurations = new Map<string, { modelId: string; hash: string }>();
  private infrastructureFailed = false;
  private readonly manager: AgentManager;
  private readonly status: RunStatusReporter;
  private phase: RunPhase = "running";
  private finishReason: string | null = null;
  private readonly startedAt = new Date().toISOString();
  private readonly roster: RosterEntry[];
  private ended = 0;
  private stopRequested = false;
  private budgetExhausted = false;
  private providerRefused = false;
  private integrityViolation = false;
  private handNo = 0;
  private hand: { handNo: number; handId: string; board: string[]; shown: HandResult["shown"] } | null = null;
  private finishing: Promise<void> | null = null;
  /** Public events of the transition in progress, published together once it completes. */
  private pending: { env: EventEnvelope; result: HandResult | null }[] = [];
  private resolveDone!: () => void;
  private recorder: HandRecorder | null = null;
  readonly persistence: PersistenceReport = { enabled: false, writeErrors: 0, storedHands: null, conservedHands: null };
  /** Resolves once the run has finished and everything has stopped. */
  readonly done = new Promise<void>((r) => (this.resolveDone = r));

  private constructor(
    private readonly o: SessionOptions,
    private readonly listener: SessionListener,
    private readonly mock: MockOpenRouter | null,
    budget: DecisionBudget,
  ) {
    const lineup = o.lineup;
    const seats=lineup.seats.slice(0,o.playerCount??6);
    this.roster = seats.map((m, seat) => rosterEntry(m, seat));
    this.budget = budget;
    const scheduler = new RealScheduler();
    this.actor = new TableActor(
      {
        ...DEFAULT_TABLE_CONFIG,
        maxSeats: o.playerCount??6,
        tableId: o.runId,
        name: "Deep Field I",
        agentTimeoutMs: lineup.decisionTimeoutMs,
        interHandMs: o.interHandMs,
        ...(o.humanActionMs ? { humanActionMs: o.humanActionMs } : {}),
        ...(o.disconnectGraceMs !== undefined ? { disconnectGraceMs: o.disconnectGraceMs } : {}),
      },
      { scheduler },
    );
    this.info = new InformationCheck(this.actor);
    const client = new CheckedClient(
      mock ? { apiKey: "practice-mock-key", baseUrl: mock.url, appTitle: "AI Poker Arena" } : { apiKey: o.apiKey!, appTitle: "AI Poker Arena", ...(o.inferenceBaseUrl ? { baseUrl: o.inferenceBaseUrl } : {}) },
      this.info,
    );
    const agents = buildRoster({ seats, gameMode:o.playerCount===2 ? "heads-up-cash":undefined, client, budget: this.budget, telemetry: this.telemetry, timeoutMs: lineup.decisionTimeoutMs, dataCollection: "deny", ...(o.mode === "live" ? { beforeDispatch: () => this.assertPaidReady(), onInfrastructureFailure: () => this.failInfrastructure() } : {}) });
    for (const [id, agent] of agents.agents) this.agentConfigurations.set(id, { modelId: agent.model.id, hash: pokerAgentConfigHash(agent.model, lineup.decisionTimeoutMs,o.playerCount===2?"heads-up-cash":undefined) });
    const modelAt = (seat: number) => agents.occupants[seat]?.modelId ?? `seat ${seat}`;

    this.status = new RunStatusReporter({
      runId: o.runId,
      mode: o.mode === "live" ? "live" : "mock",
      handsRequested: o.hands,
      sessionCapUsd: o.sessionCapUsd,
      actor: this.actor,
      telemetry: this.telemetry,
      budget: this.budget,
      modelAt,
      information: () => ({ viewsChecked: this.info.viewsChecked, promptsChecked: this.info.promptsChecked, leaks: this.info.leaks.length }),
      write: (() => {
        const file = o.statusDir ? statusFileWriter(resolve(o.statusDir, `${o.runId}.status.json`)) : null;
        return (snapshot: RunStatusSnapshot) => {
          file?.(snapshot);
          listener.status(snapshot);
        };
      })(),
    });

    this.actor.subscribe({
      event: (env) => this.onEvent(env),
      turn: (notice) => {
        if (notice.occupant.kind === "ai") this.info.view(notice.seat, projectForAgent(this.actor.projectionSource(), notice.seat));
      },
      handEnded: () => {
        this.ended++;
        // Listeners must not call commands inside the transition: defer.
        if (this.ended >= o.hands) queueMicrotask(() => this.actor.pause("hand limit reached"));
      },
      integrityViolation: () => {
        this.integrityViolation = true;
      },
    });
    this.manager = new AgentManager({
      actor: this.actor,
      scheduler,
      agentFor: agents.agentFor,
      minThinkDisplayMs: o.minThinkDisplayMs,
      onDecision: (decision) => this.onDecision(decision),
    });
    this.manager.start();
    // Every AI seat may be taken over by a human at a hand boundary; the AI refills it when they leave.
    agents.occupants.forEach((occupant, seat) => this.actor.setSeatPolicy(seat, { refill: occupant, claimable: true }));
  }

  static async create(o: SessionOptions, listener: SessionListener): Promise<ArenaSession> {
    if (o.playerCount!==undefined && o.playerCount!==2 && o.playerCount!==6) throw new Error("Sessions require two or six players");
    if (!(o.hands >= 1 && o.hands <= LIMITS.maxHands)) throw new Error(`hands must be between 1 and ${LIMITS.maxHands}`);
    if (o.mode === "live" && !o.apiKey) throw new Error("A live session needs the OpenRouter key");
    const mock =
      o.mode === "practice"
        ? await startMockOpenRouter({
            apiKey: "practice-mock-key",
            costPerRequest: 0,
            behavior: () => (o.practiceLatencyMs ? { kind: "slow", delayMs: o.practiceLatencyMs, then: { kind: "legal" } } : { kind: "legal" }),
          })
        : null;
    if (o.mode === "live" && (!o.db || !o.lease)) throw new Error("Live sessions require healthy persistence and ownership");
    const budget = o.mode === "live"
      ? await PostgresBudget.open(o.db!, o.lease!, o.sessionCapUsd, o.lineup.maxPerDecisionUsd)
      : new BudgetManager({ totalUsd: LIMITS.budgetUsd, maxPerDecisionUsd: o.lineup.maxPerDecisionUsd, sessionCapUsd: o.sessionCapUsd });
    let session: ArenaSession | null = null;
    try {
      session = new ArenaSession(o, listener, mock, budget);
      if (o.db) await session.attachRecorder(o.db);
      return session;
    } catch (error) {
      session?.manager.stop(); session?.actor.stop();
      await mock?.close();
      if (budget instanceof PostgresBudget) await budget.close().catch(() => undefined);
      throw error;
    }
  }

  /** Record this run through the M1 HandRecorder. Called before the table starts. */
  private async attachRecorder(db: ArenaDb): Promise<void> {
    const lease = this.o.lease;
    const recorder = new HandRecorder(
      db,
      (error) => {
        this.persistence.writeErrors++;
        console.error(String((error as Error).message)); // RecorderWriteError: operation and Postgres code only
        this.failInfrastructure();
      },
      lease ? (tx) => lease.guard(tx) : undefined,
      r => {
        if (r.occupant.kind !== "ai") return null;
        const config = this.agentConfigurations.get(r.occupant.agentId);
        return config?.modelId === r.occupant.modelId ? config.hash : null;
      },
    );
    await recorder.registerTable(this.actor.config, lease?.key, true);
    this.actor.subscribe(recorder);
    this.telemetry.onRecord((r) => recorder.aiDecision(r));
    this.recorder = recorder;
    this.persistence.enabled = true;
  }

  private async assertPaidReady(): Promise<void> {
    if (this.infrastructureFailed || this.halted || this.finishing || !this.recorder || !this.o.lease) throw new Error("Paid dispatch unavailable");
    await this.recorder.assertHealthy();
    await this.o.lease.assertOwner();
    if (this.infrastructureFailed || this.halted || this.finishing) throw new Error("Paid dispatch unavailable");
  }

  private failInfrastructure(): void {
    if (this.infrastructureFailed) return;
    this.infrastructureFailed = true;
    this.manager.stop(); this.actor.stop();
    queueMicrotask(() => { void this.halt("infrastructure failure: recording or accounting incomplete"); });
  }

  get runInfo(): RunInfo {
    return {
      runId: this.o.runId,
      mode: this.o.mode,
      phase: this.phase,
      finishReason: this.finishReason,
      handsRequested: this.o.hands,
      sessionCapUsd: this.o.sessionCapUsd,
      startedAt: this.startedAt,
      roster: this.roster,
      lineup: { hash: this.o.lineup.hash, preset: this.o.lineup.settings.preset, decisionTimeoutMs: this.o.lineup.decisionTimeoutMs, maxPerDecisionUsd: this.o.lineup.maxPerDecisionUsd },
    };
  }

  get reliable(): boolean { return !this.infrastructureFailed; }

  get finished(): boolean {
    return this.phase === "finished";
  }

  spectatorView(): SpectatorView {
    return projectForSpectator(this.actor.projectionSource(), { userId: null });
  }

  statusSnapshot(): RunStatusSnapshot {
    return this.status.snapshot();
  }

  start(): void {
    if (this.infrastructureFailed || this.halted) throw new Error("Session is not ready");
    this.listener.run(this.runInfo);
    this.actor.start();
  }

  /** Pause at the end of the current hand (immediately if between hands). */
  pauseAfterHand(): { ok: boolean; reason?: string } {
    if (this.phase !== "running") return { ok: false, reason: `cannot pause while ${this.phase}` };
    this.setPhase("pausing");
    this.actor.pause("operator pause");
    return { ok: true };
  }

  resume(): { ok: boolean; reason?: string } {
    if (this.phase !== "paused") return { ok: false, reason: `cannot resume while ${this.phase}` };
    this.setPhase("running");
    this.actor.resume();
    return { ok: true };
  }

  /** Finish the run at the end of the current hand (immediately if paused or between hands). */
  stopAfterHand(): { ok: boolean; reason?: string } {
    if (this.phase === "finished" || this.phase === "stopping") return { ok: false, reason: `already ${this.phase}` };
    this.stopRequested = true;
    if (this.phase === "paused") {
      void this.finish("stopped by operator");
    } else {
      this.setPhase("stopping");
      this.actor.pause("operator stop");
    }
    return { ok: true };
  }

  private setPhase(phase: RunPhase): void {
    if (this.phase === phase) return;
    this.phase = phase;
    this.flushEvents();
    this.listener.run(this.runInfo);
  }

  /**
   * Publish the buffered events of a completed transition. Commands run
   * synchronously, so by the time this microtask (or a decision) runs, the
   * transition is complete and the spectator view describes its end state.
   */
  private flushEvents(): void {
    const batch = this.pending;
    if (batch.length === 0) return;
    this.pending = [];
    const view = this.spectatorView();
    batch.forEach(({ env, result }, i) => {
      this.listener.event(env, i === batch.length - 1 ? view : null);
      if (result) this.listener.handResult(result);
    });
    this.listener.transition?.();
  }

  private onEvent(env: EventEnvelope): void {
    const e = env.event;
    if (visibleTo(env, null)) this.collect(env);
    if (e.type === "TableStatusChanged" && e.status === "paused") {
      // A pause takes effect at a hand boundary. Decide here whether the run ends.
      const reason = this.endReason();
      if (reason) queueMicrotask(() => void this.finish(reason));
      else if (this.phase === "pausing") this.setPhase("paused");
    }
  }

  /** Buffer a public event (seat-private events never reach here) and track the hand's public facts. */
  private collect(env: EventEnvelope): void {
    const e = env.event;
    if (this.pending.length === 0) queueMicrotask(() => this.flushEvents());
    let result: HandResult | null = null;
    if (e.type === "HandStarted") {
      this.handNo = e.handNo;
      this.hand = { handNo: e.handNo, handId: e.handId, board: [], shown: [] };
    } else if (e.type === "StreetDealt" && this.hand) {
      this.hand.board = [...e.board];
    } else if (e.type === "Showdown" && this.hand) {
      this.hand.shown = e.hands.map((h) => ({ seat: h.seat, cards: [h.cards[0], h.cards[1]] as [string, string] }));
    }
    if (e.type === "HandEnded" && this.hand) {
      // One entry per winning seat: pot fragments are summed for display (amounts unchanged).
      const winners = new Map<number, { seat: number; amount: number; handRank: string | null; bestHand: string[] | null }>();
      for (const w of e.winners) {
        const prev = winners.get(w.seat);
        // Only a hand shown down has public best cards.
        const bestHand = this.hand.shown.length > 0 ? (prev?.bestHand ?? w.bestHand) : null;
        winners.set(w.seat, { seat: w.seat, amount: (prev?.amount ?? 0) + w.amount, handRank: prev?.handRank ?? w.handRank, bestHand });
      }
      result = { handNo: this.hand.handNo, handId: this.hand.handId, board: this.hand.board, winners: [...winners.values()], shown: this.hand.shown, net: e.net };
      this.hand = null;
    }
    this.pending.push({ env, result });
  }

  private endReason(): string | null {
    if (this.integrityViolation) return "chip integrity violation";
    if (this.providerRefused) return "OpenRouter refused the request (key, credits or permissions)";
    if (this.budgetExhausted) return "session budget exhausted";
    if (this.stopRequested) return "stopped by operator";
    if (this.ended >= this.o.hands) return "hand limit reached";
    return null;
  }

  private onDecision(decision: AgentDecision): void {
    // The decision's action has been applied: its events go out first.
    this.flushEvents();
    const r = decision.record;
    if (decision.source === "fallback_budget") this.budgetExhausted = true;
    if (decision.fatal) this.providerRefused = true;
    this.listener.decision({
      seat: r.seat,
      modelId: r.modelId,
      handNo: this.handNo,
      street: r.street,
      source: decision.source,
      latencyMs: r.latencyMs,
      attempts: r.attempts,
      promptTokens: r.promptTokens,
      completionTokens: r.completionTokens,
      costUsd: r.reportedCostUsd ?? r.estimatedCostUsd,
      costKind: r.reportedCostUsd !== null ? "reported" : r.estimatedCostUsd !== null ? "estimated" : null,
      errorClass: r.errorClass,
    });
    const i = decision.intent;
    this.listener.insight?.({
      runId: this.o.runId,
      handNo: this.handNo,
      handId: r.handId,
      seat: r.seat,
      modelId: r.modelId,
      label: this.roster[r.seat]?.label ?? r.modelId,
      street: r.street,
      action: "amount" in i && typeof i.amount === "number" ? `${i.kind} ${i.amount}` : i.kind,
      source: decision.source,
      latencyMs: r.latencyMs,
      costUsd: r.reportedCostUsd ?? r.estimatedCostUsd,
      rationale: r.publicRationale.slice(0, 600),
      reasoning: r.reasoningText,
    });
  }

  /** Stop now, mid-hand if need be (ownership lost). The new owner's recovery voids the hand. */
  halt(reason: string): Promise<void> {
    this.halted = true;
    return this.finish(reason);
  }
  private halted = false;

  private finish(reason: string): Promise<void> {
    this.finishing ??= (async () => {
      this.flushEvents();
      this.finishReason = reason;
      this.manager.stop();
      this.actor.stop();
      await this.manager.idle();
      await this.mock?.close();
      try {
        if (this.budget instanceof PostgresBudget) await this.budget.close();
        if (this.recorder && this.o.db) {
          await this.recorder.flush();
          if (this.halted || this.infrastructureFailed) await this.recorder.invalidate("infrastructure failure or interrupted run");
          const stored = await listHands(this.o.db, { limit: 100, runId: this.o.runId });
          this.persistence.storedHands = stored.length;
          this.persistence.conservedHands = stored.filter(h => h.chipsConserved).length;
          if (!this.halted && !this.infrastructureFailed) await this.recorder.complete(this.ended);
        }
      } catch {
        this.infrastructureFailed = true;
        if (!reason.includes("ownership lost")) this.finishReason = "infrastructure failure: recording or accounting incomplete";
        await this.recorder?.invalidate().catch(() => undefined);
      }
      const completed = !this.infrastructureFailed && reason === "hand limit reached";
      this.status.finish(completed ? "completed" : "stopped", this.finishReason!);
      this.setPhase("finished");
      this.resolveDone();
    })();
    return this.finishing;
  }
}
