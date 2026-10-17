import type { ActionIntent, EventEnvelope, HandEvent, LegalActions, SeatNo } from "@arena/protocol";
import {
  DEFAULT_TABLE_CONFIG,
  FakeScheduler,
  TableActor,
  type ArenaTableConfig,
  type HandEndRecord,
  type HandStartRecord,
  type OccupantSpec,
  type SeatSessionRecord,
  type TurnNotice,
} from "../src";

export function ai(n: number): OccupantSpec {
  return { kind: "ai", agentId: `agent-${n}`, modelId: `vendor/model-${n}`, label: `Model ${n}` };
}

export function human(name: string): OccupantSpec {
  return { kind: "human", userId: `user-${name}`, displayName: name };
}

/** Plays every AI turn with a simple deterministic policy after `thinkMs`. */
export type Policy = (legal: LegalActions, notice: TurnNotice) => ActionIntent;

export const passivePolicy: Policy = (legal) => (legal.canCheck ? { kind: "check" } : { kind: "call" });

export function mixedPolicy(seed = 1): Policy {
  let a = seed >>> 0;
  const rand = () => {
    a = (a * 1664525 + 1013904223) >>> 0;
    return a / 2 ** 32;
  };
  return (legal) => {
    const r = rand();
    if (legal.canFold && r < 0.2) return { kind: "fold" };
    const range = legal.bet ?? legal.raise;
    if (range && r > 0.85) return legal.bet ? { kind: "bet", amount: range.min } : { kind: "raise", amount: range.min };
    if (range && r > 0.98) return { kind: "all_in" };
    return legal.canCheck ? { kind: "check" } : { kind: "call" };
  };
}

/** Every harness created in a test file; `setup.ts` checks them after each test. */
export const liveHarnesses: Harness[] = [];

export class Harness {
  readonly scheduler = new FakeScheduler();
  readonly actor: TableActor;
  readonly events: EventEnvelope[] = [];
  readonly turns: TurnNotice[] = [];
  readonly handsStarted: HandStartRecord[] = [];
  readonly handsEnded: HandEndRecord[] = [];
  readonly sessionsOpened: SeatSessionRecord[] = [];
  readonly sessionsClosed: SeatSessionRecord[] = [];
  readonly sessionsToppedUp: SeatSessionRecord[] = [];
  readonly violations: unknown[] = [];
  aiPolicy: Policy = passivePolicy;
  thinkMs = 1_000;
  private nextId = 0;
  private nextSeed = 0;

  constructor(overrides: Partial<ArenaTableConfig> = {}) {
    const config = { ...DEFAULT_TABLE_CONFIG, tableId: "t1", name: "Test table", ...overrides };
    this.actor = new TableActor(config, {
        scheduler: this.scheduler,
        ids: () => `${config.tableId}-${++this.nextId}`,
        seeds: () => (++this.nextSeed).toString(16).padStart(64, "0"),
      });
    liveHarnesses.push(this);
    this.actor.subscribe({
      event: (e) => this.events.push(e),
      turn: (t) => {
        this.turns.push(t);
        if (t.occupant.kind === "ai") {
          this.scheduler.setTimeout(() => {
            if (this.actor.openTurn?.turnId === t.turnId) {
              const result = this.actor.submitAction(t.seat, this.aiPolicy(t.legal, t), { source: "model", turnId: t.turnId });
              if (!result.ok) throw new Error(`AI action rejected: ${result.message}`);
            }
          }, this.thinkMs);
        }
      },
      handStarted: (r) => this.handsStarted.push(r),
      handEnded: (r) => {
        this.handsEnded.push(r);
        // Chip conservation after every hand: nets sum to zero and the table
        // ledger balances.
        const net = r.participants.reduce((sum, p) => sum + p.net, 0);
        if (net !== 0) this.violations.push({ hand: r.handId, net });
        const audit = this.actor.chipAudit();
        if (!audit.balanced) this.violations.push({ hand: r.handId, audit });
      },
      sessionOpened: (r) => this.sessionsOpened.push(r),
      sessionClosed: (r) => this.sessionsClosed.push(r),
      sessionToppedUp: (r) => this.sessionsToppedUp.push(r),
      integrityViolation: (v) => this.violations.push(v),
    });
  }

  /** Seat AIs at the given seats as permanent refills and start the table. */
  withAis(seats: SeatNo[]): this {
    for (const seat of seats) this.actor.setSeatPolicy(seat, { refill: ai(seat) });
    return this;
  }

  advance(ms: number): void {
    this.scheduler.advance(ms);
  }

  /** Advance until `n` more hands have ended (or give up after a day of table time). */
  playHands(n: number): void {
    const target = this.handsEnded.length + n;
    const deadline = this.scheduler.now() + 24 * 3600_000;
    while (this.handsEnded.length < target && this.scheduler.now() < deadline) this.scheduler.advance(500);
    if (this.handsEnded.length < target) throw new Error(`Only ${this.handsEnded.length} hands ended`);
  }

  /** Advance until the open turn belongs to `seat`. */
  untilTurn(seat: SeatNo, maxMs = 600_000): TurnNotice {
    const deadline = this.scheduler.now() + maxMs;
    while (this.actor.openTurn?.seat !== seat && this.scheduler.now() < deadline) this.scheduler.advance(100);
    const turn = this.turns.at(-1);
    if (!turn || this.actor.openTurn?.seat !== seat) throw new Error(`Seat ${seat} never got the turn`);
    return turn;
  }

  /** Advance until a hand is in progress (dealt). */
  untilHandStarts(maxMs = 120_000): HandStartRecord {
    const before = this.handsStarted.length;
    const deadline = this.scheduler.now() + maxMs;
    while (this.handsStarted.length === before && this.scheduler.now() < deadline) this.scheduler.advance(100);
    const hand = this.handsStarted.at(-1);
    if (this.handsStarted.length === before || !hand) throw new Error("No hand started");
    return hand;
  }

  of<T extends HandEvent["type"] | "SeatChanged" | "TableStatusChanged">(type: T) {
    return this.events.filter((e) => e.event.type === type) as (EventEnvelope & {
      event: Extract<EventEnvelope["event"], { type: T }>;
    })[];
  }
}
