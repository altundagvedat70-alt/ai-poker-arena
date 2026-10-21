import { z } from "zod";
import { CardSchema, LegalActionsSchema, PotSchema, SeatNoSchema, StreetSchema } from "./game";

/*
 * Outbound views. Every schema is `.strict()`: parsing a projected view with
 * its schema rejects any field the allow-list did not intend to send.
 */

const HoleCardsSchema = z.tuple([CardSchema, CardSchema]);

export const SeatStatusSchema = z.enum([
  "empty",
  "reserved", // human joining next hand
  "waiting", // seated, will be dealt next hand
  "active",
  "folded",
  "all_in",
  "sitting_out",
  "leaving",
  "busted",
]);
export type SeatStatus = z.infer<typeof SeatStatusSchema>;

export const OccupantSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ai"), label: z.string(), modelId: z.string() }).strict(),
  z.object({ kind: z.literal("human"), displayName: z.string() }).strict(),
]);
export type Occupant = z.infer<typeof OccupantSchema>;

export const PublicSeatSchema = z
  .object({
    seat: SeatNoSchema,
    occupant: OccupantSchema.nullable(),
    status: SeatStatusSchema,
    connected: z.boolean(),
    stack: z.number().int().nonnegative(),
    streetBet: z.number().int().nonnegative(),
    inHand: z.boolean(),
    /** True when the seat holds face-down cards; clients draw card backs. */
    hasCards: z.boolean(),
    /** Only cards already revealed at showdown. */
    shownCards: HoleCardsSchema.nullable(),
  })
  .strict();
export type PublicSeat = z.infer<typeof PublicSeatSchema>;

export const TableStatusSchema = z.enum(["waiting", "hand_in_progress", "between_hands", "paused"]);
export type TableStatus = z.infer<typeof TableStatusSchema>;

const publicTableShape = {
  tableId: z.string(),
  tableName: z.string(),
  status: TableStatusSchema,
  stateVersion: z.number().int().nonnegative(),
  handId: z.string().nullable(),
  handNo: z.number().int().nonnegative(),
  street: StreetSchema.nullable(),
  buttonSeat: SeatNoSchema.nullable(),
  smallBlind: z.number().int().positive(),
  bigBlind: z.number().int().positive(),
  board: z.array(CardSchema),
  pots: z.array(PotSchema),
  actionTo: SeatNoSchema.nullable(),
  turnDeadlineAt: z.number().nullable(),
  seats: z.array(PublicSeatSchema),
};

export const SpectatorViewSchema = z
  .object({
    ...publicTableShape,
    role: z.literal("spectator"),
    /** Present only when hole-card cam is permitted for this hand and viewer. */
    holeCam: z.array(z.object({ seat: SeatNoSchema, cards: HoleCardsSchema }).strict()).nullable(),
  })
  .strict();
export type SpectatorView = z.infer<typeof SpectatorViewSchema>;

export const SeatViewSchema = z
  .object({
    ...publicTableShape,
    role: z.literal("player"),
    you: z
      .object({
        seat: SeatNoSchema,
        holeCards: HoleCardsSchema.nullable(),
        legal: LegalActionsSchema.nullable(),
      })
      .strict(),
  })
  .strict();
export type SeatView = z.infer<typeof SeatViewSchema>;

export const PositionSchema = z.enum(["BTN", "SB", "BB", "UTG", "MP", "HJ", "CO"]);
export type Position = z.infer<typeof PositionSchema>;

/*
 * Tournament context, schema "tournament-context-v1" (sit-and-go prompt six-max-tournament-v2).
 * Opponents stay anonymous: seats only, never agent or model identities.
 *
 * `hand` is the authoritative hand-start state. It is derived from the immutable results of earlier
 * hands, is identical for every agent dealt into the hand, and its digest is recorded with the hand.
 * `decision` is this seat's per-decision addition, computed when the turn's view is snapshotted.
 * Current stacks, street bets, pots and actions stay in the base view (the only source of betting
 * state); `decision` adds only hand-start stacks and what they imply.
 */
const TournamentLevelSchema = z.object({
  /** 1-based index into the manifest's blind schedule. */
  number: z.number().int().positive(),
  smallBlind: z.number().int().positive(),
  bigBlind: z.number().int().positive(),
  /** This format has no antes. */
  ante: z.literal(0),
}).strict();

export const TournamentHandContextSchema = z.object({
  schema: z.literal("tournament-context-v1"),
  format: z.literal("sit-and-go"),
  /** 1-based tournament hand number: completed verified hands + 1. */
  handNumber: z.number().int().positive(),
  totalEntrants: z.number().int().positive(),
  /** Entrants with chips at hand start; all of them are dealt in. */
  remaining: z.number().int().min(2),
  eliminated: z.number().int().nonnegative(),
  phase: z.enum(["six-handed", "five-handed", "four-handed", "three-handed", "heads-up"]),
  headsUp: z.boolean(),
  level: TournamentLevelSchema,
  /** The next scheduled level, or null at the final level. */
  nextLevel: TournamentLevelSchema.omit({ ante: true }).extend({
    /** The first tournament hand played at this level. */
    startsAtHand: z.number().int().positive(),
    /** Hands after this one before the increase: startsAtHand - handNumber. */
    handsUntil: z.number().int().positive(),
  }).strict().nullable(),
  /** Remaining entrants by hand-start stack, highest first; equal stacks share a rank. */
  standings: z.array(z.object({ seat: SeatNoSchema, stack: z.number().int().positive(), chipRank: z.number().int().positive() }).strict()),
  /** Earlier eliminations in order: the seat, the hand it busted in and its finishing place. */
  eliminations: z.array(z.object({ hand: z.number().int().positive(), seat: SeatNoSchema, place: z.number().int().positive(), shared: z.boolean() }).strict()),
}).strict();
export type TournamentHandContext = z.infer<typeof TournamentHandContextSchema>;

export const TournamentDecisionContextSchema = z.object({
  you: z.object({
    handStartStack: z.number().int().positive(),
    /** handStartStack - you.stack: everything this seat has put in this hand (blinds included). */
    committed: z.number().int().nonnegative(),
    /** you.stack / bigBlind, rounded to two decimals. */
    stackBb: z.number().nonnegative(),
    handStartBb: z.number().positive(),
    chipRank: z.number().int().positive(),
  }).strict(),
  /** One entry per opponent in the base view's `seats`, same order. */
  opponents: z.array(z.object({ seat: SeatNoSchema, handStartStack: z.number().int().positive(), committed: z.number().int().nonnegative(), chipRank: z.number().int().positive() }).strict()),
  remainingOpponents: z.number().int().positive(),
}).strict();
export type TournamentDecisionContext = z.infer<typeof TournamentDecisionContextSchema>;

/**
 * What an AI agent sees. Same information as a human in that seat, minus
 * anything identifying opponents (names, model IDs, human/AI kind).
 */
export const AgentViewSchema = z
  .object({
    handNo: z.number().int(),
    smallBlind: z.number().int(),
    bigBlind: z.number().int(),
    street: StreetSchema,
    board: z.array(CardSchema),
    pots: z.array(PotSchema),
    you: z
      .object({
        seat: SeatNoSchema,
        position: PositionSchema,
        stack: z.number().int(),
        streetBet: z.number().int(),
        holeCards: HoleCardsSchema,
      })
      .strict(),
    seats: z.array(
      z
        .object({
          seat: SeatNoSchema,
          position: PositionSchema,
          stack: z.number().int(),
          streetBet: z.number().int(),
          status: z.enum(["active", "folded", "all_in"]),
        })
        .strict(),
    ),
    history: z.array(
      z
        .object({
          street: StreetSchema,
          board: z.array(CardSchema),
          actions: z.array(
            z
              .object({
                seat: SeatNoSchema,
                action: z.enum(["fold", "check", "call", "bet", "raise"]),
                streetBet: z.number().int(),
                allIn: z.boolean(),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
    legal: LegalActionsSchema,
    /** Tournament play with a context-aware prompt only. `handNo` then equals `tournament.hand.handNumber`. */
    tournament: z.object({ hand: TournamentHandContextSchema, decision: TournamentDecisionContextSchema }).strict().optional(),
  })
  .strict();
export type AgentView = z.infer<typeof AgentViewSchema>;
