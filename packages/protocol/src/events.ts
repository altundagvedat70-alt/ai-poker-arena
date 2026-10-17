import type { ActionKind, ActionSource, Card, Pot, SeatNo, Street } from "./game";
import type { Occupant, SeatStatus, TableStatus } from "./views";

/**
 * Domain events produced by the engine adapter and the table actor. They are
 * the only description of a hand that leaves the authoritative core; every
 * client and AI view is projected from them plus the projector's allow-list.
 */
export type HandEvent =
  | {
      type: "HandStarted";
      handId: string;
      handNo: number;
      buttonSeat: SeatNo;
      smallBlindSeat: SeatNo | null;
      bigBlindSeat: SeatNo | null;
      smallBlind: number;
      bigBlind: number;
      /** Stacks before blinds are posted. */
      seats: { seat: SeatNo; stack: number }[];
      seedCommitment: string;
    }
  | { type: "BlindsPosted"; posts: { seat: SeatNo; blind: "small" | "big"; amount: number }[] }
  | { type: "HoleCardsDealt"; seat: SeatNo; cards: [Card, Card] }
  | { type: "TurnStarted"; seat: SeatNo; street: Street }
  | {
      type: "ActionTaken";
      seat: SeatNo;
      action: ActionKind;
      /** Chips moved from stack to the table by this action. */
      chipsAdded: number;
      /** The seat's street total after the action. */
      streetBet: number;
      allIn: boolean;
      stackAfter: number;
      source: ActionSource;
    }
  | { type: "UncalledBetReturned"; seat: SeatNo; amount: number }
  | { type: "StreetDealt"; street: Exclude<Street, "preflop" | "showdown">; cards: Card[]; board: Card[] }
  | { type: "PotsUpdated"; pots: Pot[] }
  | { type: "Showdown"; hands: { seat: SeatNo; cards: [Card, Card] }[] }
  | {
      type: "HandEnded";
      handId: string;
      winners: { seat: SeatNo; amount: number; handRank: string | null; bestHand: Card[] | null }[];
      /** Net chip change this hand, per seat dealt in. */
      net: { seat: SeatNo; amount: number }[];
      stacks: { seat: SeatNo; stack: number }[];
      seed: string;
    };

export type HandEventType = HandEvent["type"];

export const HAND_EVENT_TYPES: ReadonlySet<HandEventType> = new Set<HandEventType>([
  "HandStarted",
  "BlindsPosted",
  "HoleCardsDealt",
  "TurnStarted",
  "ActionTaken",
  "UncalledBetReturned",
  "StreetDealt",
  "PotsUpdated",
  "Showdown",
  "HandEnded",
]);

/** Table membership and status changes, outside any one hand's logic. */
export type TableEvent =
  | {
      type: "SeatChanged";
      seat: SeatNo;
      status: SeatStatus;
      occupant: Occupant | null;
      stack: number;
      /** Present when chips left the table with this change (stand, cash-out). */
      cashOut?: number;
    }
  | { type: "TableStatusChanged"; status: TableStatus; reason: string };

export type ArenaEvent = HandEvent | TableEvent;

/** Who may see an event. Seat-private events go only to that seat's owner. */
export type Visibility = { kind: "public" } | { kind: "seat"; seat: SeatNo };

export interface EventEnvelope<E = ArenaEvent> {
  /** Monotonic per table stream. */
  seq: number;
  tableId: string;
  /** The hand in progress when the event happened, if any. */
  handId: string | null;
  stateVersion: number;
  at: number;
  visibility: Visibility;
  event: E;
}
