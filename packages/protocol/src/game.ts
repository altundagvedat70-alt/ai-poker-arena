import { z } from "zod";

/** Two-character card code: rank (2-9, T, J, Q, K, A) + suit (s, h, d, c). */
export const CardSchema = z.string().regex(/^[2-9TJQKA][shdc]$/);
export type Card = z.infer<typeof CardSchema>;

export const StreetSchema = z.enum(["preflop", "flop", "turn", "river", "showdown"]);
export type Street = z.infer<typeof StreetSchema>;

export const SeatNoSchema = z.number().int().min(0).max(9);
export type SeatNo = number;

/** What a player or agent asks to do. Amounts for bet/raise are street totals ("raise to"). */
export const ActionIntentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fold") }),
  z.object({ kind: z.literal("check") }),
  z.object({ kind: z.literal("call") }),
  z.object({ kind: z.literal("bet"), amount: z.number().int().positive() }),
  z.object({ kind: z.literal("raise"), amount: z.number().int().positive() }),
  z.object({ kind: z.literal("all_in") }),
]);
export type ActionIntent = z.infer<typeof ActionIntentSchema>;

export type ActionKind = "fold" | "check" | "call" | "bet" | "raise";

/** Who or what produced an action that reached the engine. */
export type ActionSource =
  | "human"
  | "human_timeout"
  | "pre_action"
  | "model"
  | "corrected"
  | "fallback_timeout"
  | "fallback_invalid"
  | "fallback_error"
  | "fallback_budget"
  | "leave_now"
  /** A check applied for the player because there was no decision to make. */
  | "auto"
  | "test";

export const ChipRangeSchema = z.object({ min: z.number().int(), max: z.number().int() });

/**
 * The complete legal action set for the seat to act. Bet and raise ranges are
 * street totals; `max` is always the all-in amount.
 */
export const LegalActionsSchema = z.object({
  seat: SeatNoSchema,
  toCall: z.number().int().nonnegative(),
  canFold: z.boolean(),
  canCheck: z.boolean(),
  call: z.object({ amount: z.number().int().positive(), allIn: z.boolean() }).nullable(),
  bet: ChipRangeSchema.nullable(),
  raise: ChipRangeSchema.nullable(),
});
export type LegalActions = z.infer<typeof LegalActionsSchema>;

export const PotSchema = z.object({
  amount: z.number().int().nonnegative(),
  eligibleSeats: z.array(SeatNoSchema),
});
export type Pot = z.infer<typeof PotSchema>;
