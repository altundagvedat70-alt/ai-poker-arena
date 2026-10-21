import { createHash } from "node:crypto";
import type { AgentView, LegalActions } from "@arena/protocol";
import type { ChatMessage } from "./client";

export const PROMPT_VERSION = "neutral-v1";
export type PokerMode = "heads-up-cash" | "heads-up-elimination" | "six-max-tournament" | "six-max-tournament-context";

/**
 * Identical for every model: the rules of the response, nothing about how to
 * play. No persona, no style guidance, no strategy advice (plan decision:
 * models develop observable styles on their own).
 */
export const SYSTEM_PROMPT = [
  "You are playing six-handed No-Limit Texas Hold'em as one seat in a cash game with play-money chips.",
  "Your goal is to maximize your chips over many hands.",
  "On each turn you receive the game state from your seat's perspective and the exact list of legal actions.",
  "Reply with a single JSON object matching the required schema and nothing else.",
  'For "bet" and "raise", "amount" is the total you will have committed on this street after acting ("raise to"); for every other action it is null.',
  "Choose only from the legal actions.",
  'Your "public_rationale" will be shown to spectators after the hand. Keep it to one or two sentences.',
].join(" ");

/** Explicit new contexts; the approved six-player prompt remains byte-for-byte unchanged. */
export function promptSpec(mode?: PokerMode): { version: string; system: string } {
  if (!mode) return { version: PROMPT_VERSION, system: SYSTEM_PROMPT };
  if (mode === "six-max-tournament-context") return { version: "six-max-tournament-v2", system: `${promptSpec("six-max-tournament").system} Each turn also states the tournament context: hand number, blind level and schedule, entrants remaining, chip standings and eliminations.` };
  if (mode === "six-max-tournament") return { version: "six-max-tournament-v1", system: SYSTEM_PROMPT
    .replace("as one seat in a cash game", "as one entrant in a sit-and-go tournament (no rebuys)")
    .replace("Your goal is to maximize your chips over many hands.", "Your goal is to be the last entrant with chips. Blinds increase as hands are completed. An entrant with zero chips is permanently eliminated.") };
  return { version: `${mode}-v1`, system: SYSTEM_PROMPT.replace("six-handed", "heads-up")
    .replace("as one seat in a cash game", mode === "heads-up-elimination" ? "as one entrant in an elimination match with no rebuys" : "as one seat in a cash game")
    .replace("Your goal is to maximize your chips over many hands.", mode === "heads-up-elimination" ? "Your goal is to win all the chips. An entrant with zero chips is permanently eliminated." : "Your goal is to maximize your chips over many hands.") };
}

/** JSON Schema for `response_format` (strict mode: every property required, nothing extra). */
export const ACTION_JSON_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["fold", "check", "call", "bet", "raise", "all_in"],
      description: "One of the legal actions listed in the state.",
    },
    amount: {
      type: ["integer", "null"],
      description:
        'For bet/raise: the TOTAL chips you will have committed on this street after the action ("raise to"). Null for fold/check/call/all_in.',
    },
    public_rationale: {
      type: "string",
      description: "One or two sentences explaining the decision to spectators. Shown after the hand.",
    },
  },
  required: ["action", "amount", "public_rationale"],
  additionalProperties: false,
} as const;

const fmt = (n: number) => n.toLocaleString("en-US");

export function legalLine(legal: LegalActions): string {
  const parts: string[] = [];
  if (legal.canFold) parts.push("fold");
  if (legal.canCheck) parts.push("check");
  if (legal.call) parts.push(`call ${fmt(legal.call.amount)}${legal.call.allIn ? " (all-in)" : ""}`);
  if (legal.bet) parts.push(legal.bet.min === legal.bet.max ? `bet ${fmt(legal.bet.max)} (all-in)` : `bet [${fmt(legal.bet.min)} … ${fmt(legal.bet.max)}]`);
  if (legal.raise)
    parts.push(legal.raise.min === legal.raise.max ? `raise to ${fmt(legal.raise.max)} (all-in)` : `raise to [${fmt(legal.raise.min)} … ${fmt(legal.raise.max)}]`);
  const allIn = legal.raise?.max ?? legal.bet?.max ?? (legal.call?.allIn ? legal.call.amount : null);
  if (allIn !== null) parts.push(`all_in`);
  return parts.join(" | ");
}

/**
 * The user message: compact, deterministic text built only from the agent's
 * own view. Opponents are seats and positions; no names, models or kinds.
 */
export function buildUserMessage(view: AgentView, mode?: PokerMode): string {
  if (mode === "six-max-tournament-context") return tournamentUserMessage(view);
  const lines: string[] = [];
  lines.push(`HAND #${view.handNo}  Blinds ${fmt(view.smallBlind)}/${fmt(view.bigBlind)}  Table: ${mode && mode !== "six-max-tournament" ? "Heads-up" : "6-max"} NLHE  Street: ${view.street.toUpperCase()}`);
  lines.push(
    `You: Seat ${view.you.seat} (${view.you.position})  Stack ${fmt(view.you.stack)}  Street bet ${fmt(view.you.streetBet)}  Hole: ${view.you.holeCards.join(" ")}`,
  );
  lines.push(`Board: ${view.board.length ? view.board.join(" ") : "(none)"}`);
  const pots = view.pots.length
    ? view.pots.map((p, i) => `${i === 0 ? "main" : `side ${i}`} ${fmt(p.amount)}`).join(", ")
    : "(blinds and bets not yet collected)";
  lines.push(`Pots: ${pots}`);
  lines.push("Opponents:");
  for (const s of view.seats) {
    lines.push(`  Seat ${s.seat} ${s.position.padEnd(3)} stack ${fmt(s.stack).padStart(7)}  street bet ${fmt(s.streetBet)}  ${s.status}`);
  }
  lines.push("Action this hand:");
  for (const street of view.history) {
    if (street.actions.length === 0 && street.street !== "preflop") {
      lines.push(`  ${street.street.toUpperCase()} ${street.board.join(" ")}: (no action yet)`);
      continue;
    }
    const acts = street.actions
      .map((a) => `S${a.seat} ${a.action}${a.action === "bet" || a.action === "raise" || a.action === "call" ? ` ${a.action === "raise" ? "to " : ""}${fmt(a.streetBet)}` : ""}${a.allIn ? " (all-in)" : ""}`)
      .join(", ");
    const board = street.street === "preflop" ? "" : ` ${street.board.join(" ")}`;
    lines.push(`  ${street.street.toUpperCase()}${board}: ${acts || "(no action yet)"}`);
  }
  lines.push(`To call: ${fmt(view.legal.toCall)}`);
  lines.push(`LEGAL: ${legalLine(view.legal)}`);
  return lines.join("\n");
}

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
const bb = (n: number) => `${n.toLocaleString("en-US", { maximumFractionDigits: 2 })} bb`;

/**
 * six-max-tournament-v2: the v1 tournament message (whose hand number is already the tournament's)
 * with the typed tournament context rendered after its first line. Rendering only; every value comes
 * from `view.tournament`, and a missing context fails the decision rather than sending a v1 prompt.
 */
function tournamentUserMessage(view: AgentView): string {
  const t = view.tournament;
  if (!t) throw new Error("A six-max-tournament-v2 prompt needs tournament context");
  const { hand: h, decision: d } = t, big = h.level.bigBlind;
  const [first, ...rest] = buildUserMessage(view, "six-max-tournament").split("\n");
  const next = h.nextLevel
    ? `Next: level ${h.nextLevel.number} blinds ${fmt(h.nextLevel.smallBlind)}/${fmt(h.nextLevel.bigBlind)} from hand #${h.nextLevel.startsAtHand} (${h.nextLevel.handsUntil} more hand${h.nextLevel.handsUntil === 1 ? "" : "s"} at this level after this one)`
    : "Final level";
  const lines = [
    first!,
    `TOURNAMENT: sit-and-go hand #${h.handNumber} | ${h.totalEntrants} entrants | ${h.remaining} remaining | ${h.eliminated} eliminated | ${h.phase}`,
    `Level ${h.level.number}: blinds ${fmt(h.level.smallBlind)}/${fmt(big)}, no ante | ${next}`,
    `Chip standings at hand start: ${h.standings.map(s => `#${s.chipRank} Seat ${s.seat}${s.seat === view.you.seat ? " (you)" : ""} ${fmt(s.stack)} (${bb(s.stack / big)})`).join(" | ")}`,
    `Eliminated: ${h.eliminations.length ? h.eliminations.map(e => `Seat ${e.seat} in hand ${e.hand} (${e.shared ? "tied " : ""}${ordinal(e.place)})`).join(" | ") : "none"}`,
    `Your chips: started this hand with ${fmt(d.you.handStartStack)} (${bb(d.you.handStartBb)}), committed ${fmt(d.you.committed)}, stack now ${fmt(view.you.stack)} (${bb(d.you.stackBb)}), chip rank ${d.you.chipRank} of ${h.remaining}${h.headsUp ? ", heads-up" : `, ${d.remainingOpponents} opponents`}`,
    `Opponents' chips this hand: ${d.opponents.map(o => `Seat ${o.seat} started ${fmt(o.handStartStack)}, committed ${fmt(o.committed)}, rank ${o.chipRank}`).join(" | ")}`,
  ];
  return [...lines, ...rest].join("\n");
}

export function buildMessages(view: AgentView, mode?: PokerMode): ChatMessage[] {
  return [
    { role: "system", content: promptSpec(mode).system },
    { role: "user", content: buildUserMessage(view, mode) },
  ];
}

export function promptHash(messages: ChatMessage[]): string {
  return createHash("sha256").update(JSON.stringify(messages)).digest("hex").slice(0, 16);
}
