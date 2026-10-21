import type { ActionSource, Card, EventEnvelope, LegalActions, SeatNo } from "@arena/protocol";

export interface ArenaTableConfig {
  tableId: string;
  name: string;
  smallBlind: number;
  bigBlind: number;
  maxSeats: number;
  /** Chips each new seat session buys in for (and AI auto-rebuys). */
  buyIn: number;
  humanActionMs: number;
  agentTimeoutMs: number;
  /** Extra time past the agent timeout before the table acts for the seat. */
  agentGraceMs: number;
  interHandMs: number;
  /** A disconnected human is sat out at the first hand boundary after this. */
  disconnectGraceMs: number;
  /** A sitting-out seat is released after this many hands... */
  sitOutHandsBeforeRelease: number;
  /** ...or this much time, whichever comes first. */
  sitOutMsBeforeRelease: number;
  holeCamAllowed: boolean;
  aiAutoRebuy: boolean;
  /** Explicit elimination (two or six seats); busted seats cannot refill or accept takeovers. */
  elimination?: boolean;
}

export const DEFAULT_TABLE_CONFIG: Omit<ArenaTableConfig, "tableId" | "name"> = {
  smallBlind: 50,
  bigBlind: 100,
  maxSeats: 6,
  buyIn: 10_000,
  humanActionMs: 20_000,
  agentTimeoutMs: 30_000,
  agentGraceMs: 2_000,
  interHandMs: 4_000,
  disconnectGraceMs: 30_000,
  sitOutHandsBeforeRelease: 2,
  sitOutMsBeforeRelease: 180_000,
  holeCamAllowed: false,
  aiAutoRebuy: true,
};

export type OccupantSpec =
  | { kind: "ai"; agentId: string; modelId: string; label: string }
  | { kind: "human"; userId: string; displayName: string };

/**
 * "now" (Leave Table, the default): auto check/fold from this moment, cashed
 * out after the hand settles. "after_hand": keep playing this hand manually.
 */
export type LeaveMode = "after_hand" | "now";

/** Sent to listeners when a seat must decide. The AI runner and the gateway use it. */
export interface TurnNotice {
  tableId: string;
  handId: string;
  seat: SeatNo;
  occupant: OccupantSpec;
  legal: LegalActions;
  stateVersion: number;
  /** Identifies this turn; a submitted action must quote it. */
  turnId: string;
  deadlineAt: number;
}

export interface SeatSessionRecord {
  sessionId: string;
  tableId: string;
  seat: SeatNo;
  occupant: OccupantSpec;
  startedAt: number;
  endedAt: number | null;
  buyInTotal: number;
  cashOut: number | null;
  endReason: string | null;
}

export interface HandStartRecord {
  tableId: string;
  handId: string;
  handNo: number;
  startedAt: number;
  buttonSeat: SeatNo;
  smallBlindSeat: SeatNo | null;
  bigBlindSeat: SeatNo | null;
  smallBlind: number;
  bigBlind: number;
  /** Server-only until the hand ends; recorders must not persist it before then. */
  seed: string;
  seedCommitment: string;
  engineId: string;
  participants: { seat: SeatNo; sessionId: string; startStack: number; holeCards: [Card, Card] }[];
}

export interface HandEndRecord {
  tableId: string;
  handId: string;
  endedAt: number;
  seed: string;
  board: Card[];
  totalPot: number;
  participants: { seat: SeatNo; sessionId: string; endStack: number; net: number; shown: boolean }[];
  events: EventEnvelope[];
}

export type ActionResult =
  | { ok: true; duplicate?: boolean }
  | { ok: false; reason: "NOT_YOUR_TURN" | "STALE" | "ILLEGAL" | "NO_HAND" | "NOT_SEATED"; message: string };

export interface SubmitOptions {
  source: ActionSource;
  /** The turn being answered; stale or foreign turn IDs are rejected. */
  turnId: string;
}

/**
 * Observers of a table. All callbacks run synchronously inside the actor's
 * transition; anything slow (database, network, LLM) must queue its work.
 */
export interface TableListener {
  event?(env: EventEnvelope): void;
  turn?(notice: TurnNotice): void;
  handStarted?(record: HandStartRecord): void;
  handEnded?(record: HandEndRecord): void;
  sessionOpened?(record: SeatSessionRecord): void;
  sessionClosed?(record: SeatSessionRecord): void;
  /** Chips added to an open session (AI auto-rebuy). */
  sessionToppedUp?(record: SeatSessionRecord): void;
  /** The engine disagreed with the adapter's rules. The table freezes (see TableActor.mutate). */
  engineFault?(details: { tableId: string; handId: string | null; message: string }): void;
  /** Chip ledger disagreed with the engine. The table pauses itself. */
  integrityViolation?(details: { tableId: string; expected: number; actual: number }): void;
}
