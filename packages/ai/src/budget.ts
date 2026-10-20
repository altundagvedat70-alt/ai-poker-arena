import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/*
 * Application-side spending control.
 *
 * Before a request, the caller reserves the most that request could cost
 * (full prompt + every completion token at the highest applicable price). A
 * request is refused when the reservation would exceed the per-decision cap or
 * the remaining budget. After the request, the reservation is settled with
 * the cost OpenRouter reported (`usage.cost`), or, when none was reported,
 * with an estimate from the reported tokens, or failing that the full
 * reservation.
 *
 * This bounds what *this application* spends by its own accounting. It is not
 * a billing ceiling: provider-side charges can differ from `usage.cost`, an
 * aborted request may still be billed, and anything else using the same API
 * key is invisible here. Set a credit limit on the key itself for a hard cap.
 */

export interface BudgetConfig {
  /** Total for this budget (for example the $5 initial run). */
  totalUsd: number;
  /** Reservations for one decision (all its attempts together) may not exceed this. */
  maxPerDecisionUsd: number;
  /** Persist spending across processes. Omit for an in-memory budget (tests). */
  ledgerPath?: string;
  /**
   * Optional lower limit for this process only (for example a $0.05 smoke
   * test), applied on top of the ledger total. Spending still counts against
   * the ledger as usual.
   */
  sessionCapUsd?: number;
}

export interface Reservation {
  readonly id: number | string;
  readonly amountUsd: number;
  readonly modelId: string;
}

/** Storage is supplied by the arena; the AI package never imports a database. */
export interface DecisionBudget {
  snapshot(): BudgetSnapshot;
  authorizeDispatch?(reservation: Reservation): Promise<void>;
  reserve(modelId: string, estimateUsd: number, decisionReservedUsd?: number, requestKey?: string): ReserveResult | Promise<ReserveResult>;
  settle(reservation: Reservation, cost: { reportedUsd?: number | null; estimatedUsd?: number | null }): number | Promise<number>;
}

/** Money is kept in integer nano-dollars so that totals are exact. Rounded up: conservative. */
const NANO = 1e9;
const toNano = (usd: number) => Math.ceil(usd * NANO - 1e-6);
const toUsd = (nano: number) => nano / NANO;

export type ReserveResult =
  | { ok: true; reservation: Reservation }
  | { ok: false; reason: "exceeds_per_decision_cap" | "insufficient_budget"; estimateUsd: number; remainingUsd: number };

/** Persisted state, in nano-dollars (see toNano). */
interface Ledger {
  version: 2;
  totalNano: number;
  /** Settled spending: reported cost where available, otherwise the estimate. */
  spentNano: number;
  /** Sum of OpenRouter-reported `usage.cost`. */
  reportedNano: number;
  /** Sum of settlements without a reported cost (estimated). */
  unreportedNano: number;
  /** Sum of reservations made, for reconciliation against what was spent. */
  reservedTotalNano: number;
  /** Sum of (actual − reserved) where a request cost more than its reservation. */
  overrunNano: number;
  requests: number;
  refused: number;
  updatedAt: string;
}

export interface BudgetSnapshot {
  totalUsd: number;
  spentUsd: number;
  reportedUsd: number;
  unreportedUsd: number;
  reservedTotalUsd: number;
  overrunUsd: number;
  heldUsd: number;
  remainingUsd: number;
  requests: number;
  refused: number;
}

export class BudgetManager {
  private readonly open = new Map<number, Reservation & { nano: number }>();
  private nextId = 1;
  private sessionSpentNano = 0;
  private ledger: Ledger;

  constructor(readonly config: BudgetConfig) {
    if (!(config.totalUsd > 0) || !(config.maxPerDecisionUsd > 0)) throw new Error("Budget amounts must be positive");
    if (config.sessionCapUsd !== undefined && !(config.sessionCapUsd > 0)) throw new Error("Budget amounts must be positive");
    this.ledger = this.load() ?? {
      version: 2,
      totalNano: toNano(config.totalUsd),
      spentNano: 0,
      reportedNano: 0,
      unreportedNano: 0,
      reservedTotalNano: 0,
      overrunNano: 0,
      requests: 0,
      refused: 0,
      updatedAt: new Date().toISOString(),
    };
    // A persisted ledger keeps its own total: raising a budget is an explicit act.
    if (this.ledger.totalNano !== toNano(config.totalUsd)) {
      throw new Error(
        `Budget ledger ${config.ledgerPath} was created for $${toUsd(this.ledger.totalNano)}, not $${config.totalUsd}. Use a new ledger file to change the budget.`,
      );
    }
  }

  private get heldNano(): number {
    let held = 0;
    for (const r of this.open.values()) held += r.nano;
    return held;
  }

  private get remainingNano(): number {
    const held = this.heldNano;
    const ledgerLeft = this.ledger.totalNano - this.ledger.spentNano - held;
    if (this.config.sessionCapUsd === undefined) return ledgerLeft;
    return Math.min(ledgerLeft, toNano(this.config.sessionCapUsd) - this.sessionSpentNano - held);
  }

  /** Money not yet spent or held by open reservations. */
  get remainingUsd(): number {
    return toUsd(this.remainingNano);
  }

  get heldUsd(): number {
    return toUsd(this.heldNano);
  }

  snapshot(): BudgetSnapshot {
    const l = this.ledger;
    return {
      totalUsd: toUsd(l.totalNano),
      spentUsd: toUsd(l.spentNano),
      reportedUsd: toUsd(l.reportedNano),
      unreportedUsd: toUsd(l.unreportedNano),
      reservedTotalUsd: toUsd(l.reservedTotalNano),
      overrunUsd: toUsd(l.overrunNano),
      heldUsd: this.heldUsd,
      remainingUsd: this.remainingUsd,
      requests: l.requests,
      refused: l.refused,
    };
  }

  /**
   * Reserve the worst case of one request. `decisionReservedUsd` is what the
   * same decision has already reserved (earlier attempts): the decision as a
   * whole must stay within `maxPerDecisionUsd`.
   */
  reserve(modelId: string, estimateUsd: number, decisionReservedUsd = 0): ReserveResult {
    const nano = toNano(estimateUsd);
    if (toNano(decisionReservedUsd) + nano > toNano(this.config.maxPerDecisionUsd)) {
      this.ledger.refused++;
      this.save();
      return { ok: false, reason: "exceeds_per_decision_cap", estimateUsd, remainingUsd: this.remainingUsd };
    }
    if (nano > this.remainingNano) {
      this.ledger.refused++;
      this.save();
      return { ok: false, reason: "insufficient_budget", estimateUsd, remainingUsd: this.remainingUsd };
    }
    const reservation = { id: this.nextId++, amountUsd: toUsd(nano), modelId, nano };
    this.open.set(reservation.id, reservation);
    this.ledger.reservedTotalNano += nano;
    return { ok: true, reservation: { id: reservation.id, amountUsd: reservation.amountUsd, modelId } };
  }

  /**
   * Close a reservation. `reportedUsd` is OpenRouter's `usage.cost`;
   * `estimatedUsd` an estimate from reported tokens. With neither (no
   * response at all), the full reservation counts as spent, since a request
   * that timed out may still be billed.
   */
  settle(reservation: Reservation, cost: { reportedUsd?: number | null; estimatedUsd?: number | null }): number {
    const open = this.open.get(reservation.id as number);
    if (!open) throw new Error(`Reservation ${reservation.id} is not open`);
    this.open.delete(reservation.id as number);
    let spent: number;
    if (typeof cost.reportedUsd === "number" && Number.isFinite(cost.reportedUsd) && cost.reportedUsd >= 0) {
      spent = toNano(cost.reportedUsd);
      this.ledger.reportedNano += spent;
    } else {
      spent =
        typeof cost.estimatedUsd === "number" && Number.isFinite(cost.estimatedUsd) && cost.estimatedUsd >= 0 ? toNano(cost.estimatedUsd) : open.nano;
      this.ledger.unreportedNano += spent;
    }
    // A request should never cost more than its reservation (the estimate is a
    // worst case); if it does (for example a price change), record it.
    if (spent > open.nano) this.ledger.overrunNano += spent - open.nano;
    this.ledger.spentNano += spent;
    this.sessionSpentNano += spent;
    this.ledger.requests++;
    this.save();
    return toUsd(spent);
  }

  private load(): Ledger | null {
    if (!this.config.ledgerPath) return null;
    try {
      return JSON.parse(readFileSync(this.config.ledgerPath, "utf8")) as Ledger;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private save(): void {
    if (!this.config.ledgerPath) return;
    this.ledger.updatedAt = new Date().toISOString();
    mkdirSync(dirname(this.config.ledgerPath), { recursive: true });
    const tmp = `${this.config.ledgerPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.ledger, null, 2));
    renameSync(tmp, this.config.ledgerPath);
  }
}
