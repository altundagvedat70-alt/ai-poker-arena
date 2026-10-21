import { AgentViewSchema, TournamentHandContextSchema, type AgentView, type TournamentHandContext } from "@arena/protocol";
import type { ExperimentManifest } from "../benchmark/plan";

/** The sit-and-go prompt that carries tournament context. Earlier prompts never receive it. */
export const CONTEXT_PROMPT_VERSION = "six-max-tournament-v2";
export const CONTEXT_SCHEMA = "tournament-context-v1" as const;
/** Configuration validation requires every entrant to use the same prompt version. */
/**
 * Context-enabled sit-and-go: every LLM entrant is on the v2 prompt. Local policies always read the
 * typed context, and configuration validation forbids mixing them with v1 LLM entrants.
 */
export const tournamentContextEnabled = (m: ExperimentManifest): boolean =>
  m.config.championship?.format === "sit-and-go" && m.config.agents.every(a => a.kind !== "llm" || a.promptVersion === CONTEXT_PROMPT_VERSION);

const PHASES = { 6: "six-handed", 5: "five-handed", 4: "four-handed", 3: "three-handed", 2: "heads-up" } as const;
const round2 = (n: number) => Math.round(n * 100) / 100;

export interface EliminationRecord { hand: number; agentId: string; place: number; shared: boolean }

/**
 * The authoritative hand-start context, from the same verified prefix that fixes the hand's stacks,
 * positions and level (tournamentProgress). Nothing here comes from a live table.
 */
export function buildHandContext(manifest: ExperimentManifest, seats: readonly string[], stacks: Readonly<Record<string, number>>, completed: number, eliminations: readonly EliminationRecord[]): TournamentHandContext {
  const levels = manifest.config.championship!.levels;
  let index = 0;
  for (let i = 0; i < levels.length; i++) if (levels[i]!.afterHands <= completed) index = i;
  const level = levels[index]!, next = levels[index + 1], handNumber = completed + 1;
  const alive = seats.flatMap((id, seat) => stacks[id]! > 0 ? [{ seat, stack: stacks[id]! }] : []);
  const standings = alive.map(s => ({ seat: s.seat, stack: s.stack, chipRank: 1 + alive.filter(o => o.stack > s.stack).length }))
    .sort((a, b) => a.chipRank - b.chipRank || a.seat - b.seat);
  const remaining = alive.length;
  if (!(remaining in PHASES)) throw new Error("A tournament hand needs two to six entrants");
  return TournamentHandContextSchema.parse({
    schema: CONTEXT_SCHEMA, format: "sit-and-go", handNumber, totalEntrants: seats.length, remaining, eliminated: seats.length - remaining,
    phase: PHASES[remaining as keyof typeof PHASES], headsUp: remaining === 2,
    level: { number: index + 1, smallBlind: level.smallBlind, bigBlind: level.bigBlind, ante: 0 },
    nextLevel: next ? { number: index + 2, smallBlind: next.smallBlind, bigBlind: next.bigBlind, startsAtHand: next.afterHands + 1, handsUntil: next.afterHands + 1 - handNumber } : null,
    standings,
    eliminations: eliminations.map(e => ({ hand: e.hand, seat: seats.indexOf(e.agentId), place: e.place, shared: e.shared })).sort((a, b) => a.hand - b.hand || a.seat - b.seat),
  });
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
}

/**
 * The decision snapshot for one seat: the projected view plus the hand-start context. Current stacks,
 * street bets and pots come only from the view; this adds hand-start stacks and the chips each seat
 * has committed since (start - current). Any disagreement between the two sources fails closed.
 * The result is frozen: the prompt and any algorithmic agent read exactly this object.
 */
export function attachTournamentContext(view: AgentView, hand: TournamentHandContext): AgentView {
  if (view.tournament) throw new Error("Tournament context is already attached");
  if (view.smallBlind !== hand.level.smallBlind || view.bigBlind !== hand.level.bigBlind) throw new Error("Table blinds differ from the tournament level");
  const start = new Map(hand.standings.map(s => [s.seat, s]));
  const dealt = [{ seat: view.you.seat, stack: view.you.stack, streetBet: view.you.streetBet }, ...view.seats.map(s => ({ seat: s.seat, stack: s.stack, streetBet: s.streetBet }))];
  if (dealt.length !== start.size || dealt.some(d => !start.has(d.seat))) throw new Error("Dealt seats differ from the tournament's remaining entrants");
  const committed = (d: (typeof dealt)[number]) => {
    const c = start.get(d.seat)!.stack - d.stack;
    if (c < d.streetBet) throw new Error("Committed chips are below the seat's street bet");
    return c;
  };
  const inPots = view.pots.reduce((n, p) => n + p.amount, 0) + dealt.reduce((n, d) => n + d.streetBet, 0);
  if (dealt.reduce((n, d) => n + committed(d), 0) !== inPots) throw new Error("Committed chips do not match the pots and street bets");
  const own = start.get(view.you.seat)!;
  return deepFreeze(AgentViewSchema.parse({
    ...view,
    handNo: hand.handNumber,
    tournament: {
      hand,
      decision: {
        you: { handStartStack: own.stack, committed: committed(dealt[0]!), stackBb: round2(view.you.stack / hand.level.bigBlind), handStartBb: round2(own.stack / hand.level.bigBlind), chipRank: own.chipRank },
        opponents: view.seats.map(s => ({ seat: s.seat, handStartStack: start.get(s.seat)!.stack, committed: committed(dealt.find(d => d.seat === s.seat)!), chipRank: start.get(s.seat)!.chipRank })),
        remainingOpponents: hand.remaining - 1,
      },
    },
  }));
}
