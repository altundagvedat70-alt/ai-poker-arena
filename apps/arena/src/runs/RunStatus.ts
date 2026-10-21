import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentTelemetry, DecisionBudget, DecisionRecord } from "@arena/ai";
import type { ActionKind, ActionSource, HandEvent, Street } from "@arena/protocol";
import { participantFlags } from "@arena/stats";
import type { TableActor } from "../table/TableActor";

/*
 * Live run status: a small snapshot of an AI table run, rewritten as the run
 * progresses so an operator can follow it (`pnpm arena:ai status`).
 *
 * The snapshot is built from an allow-list of operational fields. It never
 * carries cards (hole or board), prompts, model output, rationales, seeds or
 * credentials: only counts, the current hand number and street, the last
 * table action (as public betting information), chip-audit results and costs.
 */

export type RunState = "running" | "completed" | "stopped";

export interface ModelRunStats {
  decisions: number;
  /** Chosen by the model (including corrected amounts). */
  model: number;
  fallbacks: number;
  timeouts: number;
  errors: number;
  meanLatencyMs: number;
  /** Reported cost where available, otherwise the estimate. */
  costUsd: number;
  /** Net chips won or lost in completed hands. */
  netChips: number;
  /** Completed hands dealt in, and of those: voluntarily put chips in preflop, raised preflop, won chips, went to showdown. */
  hands: number;
  vpip: number;
  pfr: number;
  wins: number;
  showdowns: number;
}

export interface RunStatusSnapshot {
  runId: string;
  mode: "live" | "mock";
  state: RunState;
  stopReason: string | null;
  startedAt: string;
  updatedAt: string;
  handsRequested: number;
  completedHands: number;
  currentHand: { handNo: number; street: Street } | null;
  decisions: { total: number; fallbacks: number; timeouts: number; byModel: Record<string, ModelRunStats> };
  lastAction: {
    at: string;
    handNo: number;
    seat: number;
    model: string;
    action: ActionKind;
    chipsAdded: number;
    allIn: boolean;
    source: ActionSource;
  } | null;
  lastDecision: { model: string; source: ActionSource; latencyMs: number; errorClass: string | null } | null;
  chips: { audits: number; allBalanced: boolean; last: { handNo: number; expected: number; actual: number; balanced: boolean } | null; integrityViolations: number };
  information: { viewsChecked: number; promptsChecked: number; leaks: number } | null;
  cost: {
    /** Sum of OpenRouter-reported `usage.cost` for this run. */
    reportedUsd: number;
    /** What this run charged against the budget: reported cost, else an estimate, else the full reservation. */
    estimatedUsd: number;
    sessionCapUsd: number | null;
    requests: number;
    refused: number;
  };
}

export interface RunStatusOptions {
  runId: string;
  mode: "live" | "mock";
  handsRequested: number;
  sessionCapUsd: number | null;
  actor: TableActor;
  telemetry: AgentTelemetry;
  budget: DecisionBudget;
  modelAt: (seat: number) => string;
  information?: () => { viewsChecked: number; promptsChecked: number; leaks: number };
  /** Receives every snapshot (for example statusFileWriter). */
  write: (snapshot: RunStatusSnapshot) => void;
  /** Coalesce bursts of events: at most one write per interval, plus one at each hand end. */
  minIntervalMs?: number;
}

export class RunStatusReporter {
  private readonly startedAt = new Date().toISOString();
  private readonly baseline: { spentUsd: number; reportedUsd: number; requests: number; refused: number };
  private state: RunState = "running";
  private stopReason: string | null = null;
  private completedHands = 0;
  private currentHand: RunStatusSnapshot["currentHand"] = null;
  private lastAction: RunStatusSnapshot["lastAction"] = null;
  private lastDecision: RunStatusSnapshot["lastDecision"] = null;
  private readonly byModel = new Map<string, ModelRunStats & { latencyTotal: number }>();
  private handEvents: HandEvent[] = [];
  /** Snapshot actual participants at deal time; humans never inherit an AI's winnings. */
  private handOwners = new Map<number, string>();
  private stats(model: string): ModelRunStats & { latencyTotal: number } {
    let s = this.byModel.get(model);
    if (!s) {
      s = { decisions: 0, model: 0, fallbacks: 0, timeouts: 0, errors: 0, meanLatencyMs: 0, costUsd: 0, netChips: 0, hands: 0, vpip: 0, pfr: 0, wins: 0, showdowns: 0, latencyTotal: 0 };
      this.byModel.set(model, s);
    }
    return s;
  }
  private audits = 0;
  private allBalanced = true;
  private lastAudit: RunStatusSnapshot["chips"]["last"] = null;
  private integrityViolations = 0;
  private lastWrite = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly unsubscribe: () => void;

  constructor(private readonly o: RunStatusOptions) {
    const b = o.budget.snapshot();
    this.baseline = { spentUsd: b.spentUsd, reportedUsd: b.reportedUsd, requests: b.requests, refused: b.refused };
    this.unsubscribe = o.actor.subscribe({
      handStarted: () => {
        this.handOwners = new Map(o.actor.projectionSource().seats.filter(s => s.dealtIn).map(s => [s.seat, s.occupant?.kind === "ai" ? s.occupant.modelId : s.occupant?.kind === "human" ? `human:${s.occupant.userId}` : "unknown"]));
      },
      event: (env) => {
        const e = env.event;
        // Public events of the hand in progress, for the per-model play statistics at its end.
        if (env.visibility.kind === "public" && env.handId && e.type !== "HandEnded" && e.type !== "SeatChanged" && e.type !== "TableStatusChanged") this.handEvents.push(e as HandEvent);
        if (e.type === "HandStarted") this.currentHand = { handNo: e.handNo, street: "preflop" };
        else if (e.type === "StreetDealt" && this.currentHand) this.currentHand = { ...this.currentHand, street: e.street };
        else if (e.type === "ActionTaken") {
          this.lastAction = {
            at: new Date(env.at).toISOString(),
            handNo: this.currentHand?.handNo ?? 0,
            seat: e.seat,
            model: this.handOwners.get(e.seat) ?? "unknown",
            action: e.action,
            chipsAdded: e.chipsAdded,
            allIn: e.allIn,
            source: e.source,
          };
        } else if (e.type === "HandEnded") {
          this.handEvents.push(e);
          const winners = new Set(e.winners.map((w) => w.seat));
          for (const n of e.net) {
            const st = this.stats(this.handOwners.get(n.seat) ?? "unknown");
            st.netChips += n.amount;
            st.hands++;
            if (winners.has(n.seat)) st.wins++;
          }
          for (const f of participantFlags(this.handEvents)) {
            const st = this.stats(this.handOwners.get(f.seat) ?? "unknown");
            if (f.vpip) st.vpip++;
            if (f.pfr) st.pfr++;
            if (f.wentToShowdown) st.showdowns++;
          }
          this.handEvents = [];
        } else if (e.type === "TableStatusChanged" && e.status === "paused" && this.state === "running") {
          // The runner names the final cause in finish(); keep the table's reason meanwhile.
          this.stopReason = e.reason;
        } else return;
        this.changed(false);
      },
      handEnded: () => {
        this.completedHands++;
        const audit = o.actor.chipAudit();
        this.audits++;
        this.allBalanced &&= audit.balanced;
        this.lastAudit = { handNo: this.currentHand?.handNo ?? 0, ...audit };
        this.currentHand = null;
        this.changed(true);
      },
      integrityViolation: () => {
        this.integrityViolations++;
        this.changed(true);
      },
    });
    o.telemetry.onRecord((r) => this.onDecision(r));
    this.flush();
  }

  private onDecision(r: DecisionRecord): void {
    const s = this.stats(r.modelId);
    s.decisions++;
    s.costUsd = Math.round((s.costUsd + (r.reportedCostUsd ?? r.estimatedCostUsd ?? 0)) * 1e9) / 1e9;
    if (r.source === "model" || r.source === "corrected") s.model++;
    else s.fallbacks++;
    if (r.errorClass === "timeout") s.timeouts++;
    if (r.errorClass) s.errors++;
    s.latencyTotal += r.latencyMs;
    s.meanLatencyMs = Math.round(s.latencyTotal / s.decisions);
    this.lastDecision = { model: r.modelId, source: r.source, latencyMs: r.latencyMs, errorClass: r.errorClass };
    this.changed(false);
  }

  /** The run is over: record why, write the final snapshot and stop listening. */
  finish(state: Exclude<RunState, "running">, reason: string): RunStatusSnapshot {
    this.state = state;
    this.stopReason = reason;
    this.unsubscribe();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    return this.flush();
  }

  snapshot(): RunStatusSnapshot {
    const b = this.o.budget.snapshot();
    const byModel: Record<string, ModelRunStats> = {};
    let total = 0;
    let fallbacks = 0;
    let timeouts = 0;
    for (const [model, { latencyTotal: _, ...s }] of this.byModel) {
      byModel[model] = s;
      total += s.decisions;
      fallbacks += s.fallbacks;
      timeouts += s.timeouts;
    }
    const round = (usd: number) => Math.round(usd * 1e9) / 1e9;
    return {
      runId: this.o.runId,
      mode: this.o.mode,
      state: this.state,
      stopReason: this.stopReason,
      startedAt: this.startedAt,
      updatedAt: new Date().toISOString(),
      handsRequested: this.o.handsRequested,
      completedHands: this.completedHands,
      currentHand: this.currentHand,
      decisions: { total, fallbacks, timeouts, byModel },
      lastAction: this.lastAction,
      lastDecision: this.lastDecision,
      chips: { audits: this.audits, allBalanced: this.allBalanced, last: this.lastAudit, integrityViolations: this.integrityViolations },
      information: this.o.information?.() ?? null,
      cost: {
        reportedUsd: round(b.reportedUsd - this.baseline.reportedUsd),
        estimatedUsd: round(b.spentUsd - this.baseline.spentUsd),
        sessionCapUsd: this.o.sessionCapUsd,
        requests: b.requests - this.baseline.requests,
        refused: b.refused - this.baseline.refused,
      },
    };
  }

  private changed(force: boolean): void {
    if (this.state !== "running") return;
    const wait = this.lastWrite + (this.o.minIntervalMs ?? 250) - Date.now();
    if (force || wait <= 0) {
      this.flush();
      return;
    }
    this.timer ??= setTimeout(() => {
      this.timer = null;
      if (this.state === "running") this.flush();
    }, wait);
  }

  private flush(): RunStatusSnapshot {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const snapshot = this.snapshot();
    this.lastWrite = Date.now();
    this.o.write(snapshot);
    return snapshot;
  }
}

/** Writes each snapshot atomically (temp file + rename), so readers never see a partial file. */
export function statusFileWriter(path: string): (snapshot: RunStatusSnapshot) => void {
  mkdirSync(dirname(path), { recursive: true });
  return (snapshot) => {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2));
    renameSync(tmp, path);
  };
}

/** One human-readable block for `arena:ai status`. */
export function formatRunStatus(s: RunStatusSnapshot): string {
  const lines = [
    `Run ${s.runId} (${s.mode}): ${s.state}${s.stopReason ? ` (${s.stopReason})` : ""}; updated ${s.updatedAt}`,
    `Hands: ${s.completedHands}/${s.handsRequested} completed; current ${s.currentHand ? `#${s.currentHand.handNo} ${s.currentHand.street}` : "none"}`,
    `Decisions: ${s.decisions.total} (fallbacks ${s.decisions.fallbacks}, timeouts ${s.decisions.timeouts})`,
    s.lastAction
      ? `Last action: ${s.lastAction.model} (seat ${s.lastAction.seat}) ${s.lastAction.action}${s.lastAction.chipsAdded ? ` +${s.lastAction.chipsAdded}` : ""}${s.lastAction.allIn ? " all-in" : ""} [${s.lastAction.source}] at ${s.lastAction.at}`
      : "Last action: none yet",
    `Chips: ${s.chips.audits} hand audits, ${s.chips.allBalanced ? "all balanced" : "IMBALANCE FOUND"}; integrity violations ${s.chips.integrityViolations}`,
    s.information ? `Information check: ${s.information.viewsChecked} views, ${s.information.promptsChecked} prompts, ${s.information.leaks} leaks` : "",
    `Cost: reported $${s.cost.reportedUsd.toFixed(6)}, charged to budget $${s.cost.estimatedUsd.toFixed(6)}${s.cost.sessionCapUsd !== null ? ` of $${s.cost.sessionCapUsd} cap` : ""}; requests ${s.cost.requests}, refused ${s.cost.refused}`,
    "By model:",
    ...Object.entries(s.decisions.byModel).map(
      ([m, v]) =>
        `  ${m.padEnd(30)} decisions ${String(v.decisions).padStart(3)}  model ${String(v.model).padStart(3)}  fallbacks ${v.fallbacks}  timeouts ${v.timeouts}  errors ${v.errors}  mean ${v.meanLatencyMs} ms  net ${v.netChips >= 0 ? "+" : ""}${v.netChips}  $${v.costUsd.toFixed(6)}`,
    ),
  ];
  return lines.filter(Boolean).join("\n");
}
