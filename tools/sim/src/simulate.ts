import { createHash } from "node:crypto";
import {
  DEFAULT_TABLE_CONFIG,
  FakeScheduler,
  TableActor,
  type OccupantSpec,
  type TurnNotice,
} from "@arena/arena";
import type { ActionIntent, LegalActions, SeatNo } from "@arena/protocol";
import { LeakCanary } from "./canary";

export interface SimulationOptions {
  hands: number;
  seed: number;
  /** Scripted humans who join, play, disconnect and leave at random. */
  humans: number;
  holeCamAllowed: boolean;
}

export interface SimulationReport {
  hands: number;
  payloadsChecked: number;
  leaks: string[];
  integrityViolations: number;
  humanHands: number;
  timeouts: number;
  /** Digest of every event: equal for equal options (determinism). */
  digest: string;
  simulatedHours: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomIntent(legal: LegalActions, rand: () => number): ActionIntent {
  const r = rand();
  if (legal.canFold && r < 0.25) return { kind: "fold" };
  const range = legal.bet ?? legal.raise;
  if (range && r > 0.97) return { kind: "all_in" };
  if (range && r > 0.8) {
    const amount = range.min + Math.floor(rand() * Math.min(range.max - range.min + 1, range.min * 3));
    return legal.bet ? { kind: "bet", amount } : { kind: "raise", amount };
  }
  return legal.canCheck ? { kind: "check" } : { kind: "call" };
}

/**
 * Headless table: six AI refills, claimable seats, and scripted humans who
 * join, leave (both modes), time out, disconnect and come back. Every outbound
 * payload is checked by the leak canary.
 */
export function runSimulation(opts: SimulationOptions): SimulationReport {
  const rand = mulberry32(opts.seed);
  const scheduler = new FakeScheduler();
  let ids = 0;
  const actor = new TableActor(
    { ...DEFAULT_TABLE_CONFIG, tableId: `sim-${opts.seed}`, name: "Simulation", holeCamAllowed: opts.holeCamAllowed },
    {
      scheduler,
      ids: () => `sim-${++ids}`,
      seeds: () => Array.from({ length: 8 }, () => Math.floor(rand() * 2 ** 32).toString(16).padStart(8, "0")).join(""),
    },
  );
  const canary = new LeakCanary(actor, opts.holeCamAllowed);
  const digest = createHash("sha256");
  let handsEnded = 0;
  let humanHands = 0;
  let timeouts = 0;
  let violations = 0;

  const humans: OccupantSpec[] = Array.from({ length: opts.humans }, (_, i) => ({
    kind: "human",
    userId: `human-${i}`,
    displayName: `Human ${i}`,
  }));

  const respond = (t: TurnNotice, intent: ActionIntent, delay: number, source: "model" | "human") => {
    scheduler.setTimeout(() => {
      if (actor.openTurn?.turnId !== t.turnId) return;
      const result = actor.submitAction(t.seat, intent, { source, turnId: t.turnId });
      if (!result.ok) throw new Error(`Rejected ${JSON.stringify(intent)}: ${result.message}`);
    }, delay);
  };

  actor.subscribe({
    event: (env) => {
      digest.update(JSON.stringify(env));
      if (env.event.type === "ActionTaken" && env.event.source.endsWith("timeout")) timeouts++;
    },
    integrityViolation: () => violations++,
    turn: (t) => {
      if (t.occupant.kind === "ai") return respond(t, randomIntent(t.legal, rand), 200 + Math.floor(rand() * 3000), "model");
      // Humans are slower and sometimes let the clock run out.
      if (rand() < 0.08) return;
      respond(t, randomIntent(t.legal, rand), 500 + Math.floor(rand() * 15_000), "human");
    },
    handStarted: (r) => {
      if (r.participants.some((p) => p.sessionId && humanSeat(p.seat))) humanHands++;
    },
    handEnded: () => {
      handsEnded++;
      // Between hands (in a later tick), humans come and go.
      scheduler.setTimeout(() => churn(), 1 + Math.floor(rand() * 3_000));
    },
  });

  const seatOf = (h: OccupantSpec) => (h.kind === "human" ? actor.seatOfUser(h.userId) : null);
  const humanSeat = (seat: SeatNo) => humans.some((h) => seatOf(h) === seat);

  function churn(): void {
    for (const h of humans) {
      if (h.kind !== "human") continue;
      const seat = seatOf(h);
      const r = rand();
      if (seat === null) {
        if (r < 0.15) actor.requestSeat(Math.floor(rand() * 6), h);
      } else if (r < 0.05) {
        actor.leave(seat, rand() < 0.5 ? "now" : "after_hand");
      } else if (r < 0.1) {
        actor.setConnected(h.userId, false);
      } else if (r < 0.25) {
        actor.setConnected(h.userId, true);
        actor.sitIn(h.userId);
      }
    }
  }

  for (let seat = 0; seat < 6; seat++) {
    actor.setSeatPolicy(seat, {
      refill: { kind: "ai", agentId: `ai-${seat}`, modelId: `vendor/model-${seat}`, label: `Model ${seat}` },
      claimable: seat >= 3,
    });
  }
  actor.start();

  const startedAt = scheduler.now();
  while (handsEnded < opts.hands && scheduler.pending > 0) scheduler.advance(1_000);
  actor.stop();

  return {
    hands: handsEnded,
    payloadsChecked: canary.payloadsChecked,
    leaks: canary.leaks,
    integrityViolations: violations,
    humanHands,
    timeouts,
    digest: digest.digest("hex"),
    simulatedHours: (scheduler.now() - startedAt) / 3_600_000,
  };
}
