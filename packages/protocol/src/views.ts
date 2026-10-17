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
  })
  .strict();
export type AgentView = z.infer<typeof AgentViewSchema>;
