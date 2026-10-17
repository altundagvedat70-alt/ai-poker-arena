import type {
  Card,
  EventEnvelope,
  LegalActions,
  Occupant,
  Pot,
  SeatNo,
  SeatStatus,
  Street,
  TableStatus,
} from "@arena/protocol";

/**
 * Server-internal description of a table, built by the table actor. It holds
 * secrets (every seat's hole cards), so it must never be serialized; only the
 * projectors in this package turn it into something a client or model sees.
 */
export interface TableProjectionSource {
  tableId: string;
  tableName: string;
  status: TableStatus;
  stateVersion: number;
  handId: string | null;
  handNo: number;
  street: Street | null;
  buttonSeat: SeatNo | null;
  smallBlind: number;
  bigBlind: number;
  board: Card[];
  pots: Pot[];
  actionTo: SeatNo | null;
  turnDeadlineAt: number | null;
  /** Legal actions for `actionTo`, if any. */
  legal: LegalActions | null;
  /** Table setting: spectators may see hole cards in hands with no human dealt in. */
  holeCamAllowed: boolean;
  seats: SourceSeat[];
  /** Every event of the current hand, including seat-private ones. */
  handEvents: EventEnvelope[];
}

export interface SourceSeat {
  seat: SeatNo;
  occupant: (Occupant & { userId?: string }) | null;
  status: SeatStatus;
  connected: boolean;
  stack: number;
  streetBet: number;
  /** Dealt into the current hand and not folded. */
  inHand: boolean;
  /** Dealt into the current hand (folded or not). */
  dealtIn: boolean;
  holeCards: [Card, Card] | null;
  shownCards: [Card, Card] | null;
}

/** Who is looking. A connection's user may be seated at this table. */
export interface Viewer {
  userId: string | null;
}
