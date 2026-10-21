import type { ActionIntent, AgentView, LegalActions } from "@arena/protocol";
import { chenScore, preflopCategory, readPostflop, type PostflopRead } from "./cards";

/*
 * The Hunter baseline policy: a deterministic, rule-based heuristic over the authorized AgentView only.
 * It is a starting point for later work, not a solver: nothing here is derived from or claimed to
 * approximate a game-theoretic equilibrium. Identical views and parameters always give identical output.
 */
export const HUNTER_POLICY = "hunter" as const;
export const HUNTER_POLICY_VERSION = "hunter-baseline-v1" as const;
export interface HunterParameters {
  /** At or below this effective depth (big blinds) preflop play is all-in or fold. */
  pushFoldBb: number;
  /** Value/semi-bluff bet size as a fraction of the pot. */
  betFraction: number;
  /** Shifts every preflop threshold by one Chen point: tight +1, loose −1. */
  style: "tight" | "standard" | "loose";
}
export const DEFAULT_HUNTER_PARAMETERS: Readonly<HunterParameters> = Object.freeze({ pushFoldBb: 12, betFraction: 0.6, style: "standard" });

const r4 = (n: number) => Math.round(n * 10000) / 10000;

export interface OpponentStack {
  seat: number;
  status: "active" | "all_in";
  /** min(you.stack + you.streetBet, opp.stack + opp.streetBet): what each side can have in this street. */
  streetEffective: number;
  /** min(you.stack, opp.stack): chips both can still add from here (0 against an all-in opponent). */
  behindEffective: number;
  /** min of the two hand-start stacks, when tournament context provides them. */
  handEffective: number | null;
}
export interface StackRead {
  opponents: OpponentStack[];
  /** Most this seat can still lose this street to any single live opponent who can match it. */
  atRisk: number;
  /** Strategic depth in big blinds: the largest per-opponent effective stack (hand-level when known). */
  effectiveBb: number;
}

/** Effective stacks per live opponent. Never one opponent's stack standing in for everyone's. */
export function readStacks(view: AgentView): StackRead {
  const me = view.you, myTotal = me.stack + me.streetBet, t = view.tournament?.decision;
  const opponents: OpponentStack[] = view.seats.filter(s => s.status !== "folded").map(s => {
    const start = t?.opponents.find(o => o.seat === s.seat)?.handStartStack;
    return { seat: s.seat, status: s.status as "active" | "all_in", streetEffective: Math.min(myTotal, s.stack + s.streetBet), behindEffective: Math.min(me.stack, s.stack),
      handEffective: t && start !== undefined ? Math.min(t.you.handStartStack, start) : null };
  });
  const atRisk = Math.min(me.stack, Math.max(0, ...opponents.map(o => o.streetEffective - me.streetBet)));
  const depth = Math.max(0, ...opponents.map(o => o.handEffective ?? o.streetEffective));
  return { opponents, atRisk, effectiveBb: r4(depth / view.bigBlind) };
}

export interface PotRead { toCall: number; winnable: number; odds: number }
/**
 * Pot odds for calling: toCall / (winnable + toCall). `winnable` counts only chips this seat can win:
 * collected pots it is eligible for, plus every street bet capped at its own maximum commitment this
 * street (so a call all-in for less cannot win the excess of a larger bet).
 */
export function readPot(view: AgentView): PotRead {
  const toCall = view.legal.toCall, cap = view.you.streetBet + toCall;
  const winnable = view.pots.filter(p => p.eligibleSeats.includes(view.you.seat)).reduce((n, p) => n + p.amount, 0)
    + Math.min(view.you.streetBet, cap) + view.seats.reduce((n, s) => n + Math.min(s.streetBet, cap), 0);
  return { toCall, winnable, odds: toCall === 0 ? 0 : r4(toCall / (winnable + toCall)) };
}

export interface HunterDiagnostics {
  policy: typeof HUNTER_POLICY; policyVersion: typeof HUNTER_POLICY_VERSION;
  street: AgentView["street"]; mode: "preflop-open" | "preflop-defend" | "push-fold" | "postflop"; reason: string;
  position: string; players: number; raisesThisStreet: number; aggressor: boolean;
  hand: { preflop: string; chen: number } | { relative: string; absolute: string; pair: string; boardOnly: boolean; counterfeited: boolean; outs: number; flushDraw: boolean; straightDraw: string | null; texture: string[] };
  effectiveBb: number; atRisk: number; opponents: OpponentStack[];
  potOdds: number; toCall: number; winnable: number;
  stackBb: number; blindPressure: { nextBigBlind: number; handsUntil: number } | null;
  intent: ActionIntent;
}
export interface HunterDecision { intent: ActionIntent; corrected: boolean; diagnostics: HunterDiagnostics }

/** True when the engine would accept the intent for this legal set (mirrors the adapter's checks). */
export function isLegal(intent: ActionIntent, l: LegalActions): boolean {
  switch (intent.kind) {
    case "fold": return l.canFold;
    case "check": return l.canCheck;
    case "call": return l.call !== null;
    case "bet": return !!l.bet && Number.isInteger(intent.amount) && intent.amount >= l.bet.min && intent.amount <= l.bet.max;
    case "raise": return !!l.raise && Number.isInteger(intent.amount) && intent.amount >= l.raise.min && intent.amount <= l.raise.max;
    case "all_in": return !!(l.raise || l.bet || l.call?.allIn);
  }
}
const passive = (l: LegalActions): ActionIntent => l.canCheck ? { kind: "check" } : { kind: "fold" };
const callOr = (l: LegalActions): ActionIntent => l.call ? { kind: "call" } : passive(l);
/** Bet or raise to a street total, clamped to the legal range; the maximum becomes all-in. */
function wager(l: LegalActions, target: number): ActionIntent {
  const range = l.raise ?? l.bet;
  if (!range) return callOr(l);
  const amount = Math.min(range.max, Math.max(range.min, Math.round(target)));
  return amount >= range.max ? { kind: "all_in" } : { kind: l.raise ? "raise" : "bet", amount };
}
/** All-in when this seat can still bet or raise; otherwise a call (which may itself be all-in). */
const shove = (l: LegalActions): ActionIntent => l.raise || l.bet ? { kind: "all_in" } : callOr(l);

const OPEN: Record<string, number> = { UTG: 10, MP: 9, HJ: 9, CO: 8, BTN: 7, SB: 7, BB: 8 };
const PUSH: Record<string, number> = { UTG: 9, MP: 8, HJ: 8, CO: 7, BTN: 6, SB: 6, BB: 7 };

/** The decision for one authorized snapshot. Reads nothing else. */
export function decide(view: AgentView, p: Readonly<HunterParameters>): HunterDecision {
  const l = view.legal, bb = view.bigBlind, me = view.you, styleShift = p.style === "tight" ? 1 : p.style === "loose" ? -1 : 0;
  const stacks = readStacks(view), pot = readPot(view), street = view.history.at(-1)!;
  const raises = street.actions.filter(a => a.action === "bet" || a.action === "raise").length;
  const preflopRaises = view.history[0]!.actions.filter(a => a.action === "raise" || a.action === "bet");
  const aggressor = preflopRaises.at(-1)?.seat === me.seat;
  const players = view.tournament?.hand.remaining ?? view.seats.length + 1;
  const headsUp = players === 2, live = view.seats.filter(s => s.status !== "folded").length;
  const next = view.tournament?.hand.nextLevel;
  // Blind pressure: if the next level arrives within two hands, measure depth in its big blind.
  const pressureBb = next && next.handsUntil <= 2 ? next.bigBlind : bb;
  const depthBb = Math.min(stacks.effectiveBb, r4(stacks.effectiveBb * bb / pressureBb));
  let mode: HunterDiagnostics["mode"], reason: string, intent: ActionIntent, hand: HunterDiagnostics["hand"];

  if (view.street === "preflop") {
    const chen = chenScore(me.holeCards), position = me.position;
    hand = { preflop: preflopCategory(me.holeCards), chen };
    if (depthBb <= p.pushFoldBb) {
      mode = "push-fold";
      if (preflopRaises.length === 0) {
        const threshold = (headsUp ? (position === "BTN" ? 4 : 6) : PUSH[position] ?? 8) - (depthBb <= 6 ? 2 : 0) + styleShift;
        [intent, reason] = chen >= threshold ? [shove(l), "push"] : l.canCheck ? [passive(l), "check-option"] : [passive(l), "fold-below-push-range"];
      } else {
        // Calling a short all-in usually prices near 0.4; good odds (≤ 0.33) widen the calling range.
        const threshold = (pot.odds <= 0.33 ? 7 : 9) - (depthBb <= 5 ? 1 : 0) + styleShift;
        [intent, reason] = chen >= threshold ? [me.stack <= pot.toCall || stacks.atRisk >= me.stack * 0.5 ? shove(l) : callOr(l), "call-or-shove"] : [passive(l), "fold-to-shove"];
      }
    } else if (preflopRaises.length === 0) {
      mode = "preflop-open";
      const threshold = (headsUp ? (position === "BTN" ? 6 : 8) : OPEN[position] ?? 9) + styleShift;
      const limpers = street.actions.filter(a => a.action === "call").length;
      [intent, reason] = chen >= threshold ? [wager(l, 2.5 * bb + limpers * bb), "open-raise"] : [passive(l), l.canCheck ? "check-option" : "fold-unopened"];
    } else {
      mode = "preflop-defend";
      const last = preflopRaises.at(-1)!.streetBet;
      if (preflopRaises.length === 1) {
        if (chen >= 12 + styleShift) [intent, reason] = 3 * last >= me.stack * 0.33 ? [shove(l), "three-bet-all-in"] : [wager(l, 3 * last), "three-bet"];
        // A standard raise prices a call near 0.4, so the cap admits ordinary opens and rejects big ones.
        else if (chen >= 9 + styleShift && pot.odds <= 0.42 && depthBb >= 15) [intent, reason] = [callOr(l), "call-raise"];
        else [intent, reason] = [passive(l), "fold-to-raise"];
      } else if (chen >= 14 + styleShift) [intent, reason] = [shove(l), "four-bet-all-in"];
      else if (chen >= 12 + styleShift && pot.odds <= 0.25) [intent, reason] = [callOr(l), "call-re-raise"];
      else [intent, reason] = [passive(l), "fold-to-re-raise"];
    }
  } else {
    mode = "postflop";
    const read: PostflopRead = readPostflop(me.holeCards, view.board), cls = read.relative, potNow = pot.winnable;
    const spr = me.stack / Math.max(1, potNow), river = view.street === "river";
    hand = { relative: cls, absolute: read.absolute.category, pair: read.pair, boardOnly: read.boardOnly, counterfeited: read.counterfeited, outs: read.draws.outs, flushDraw: read.draws.flush,
      straightDraw: read.draws.openEnded ? "open-ended" : read.draws.gutshot ? "gutshot" : null,
      texture: Object.entries(read.texture).filter(([k, v]) => v === true && k !== "highCard").map(([k]) => k) };
    const committed = view.tournament?.decision.you.committed, handStart = view.tournament?.decision.you.handStartStack;
    const potCommitted = spr <= 0.5 || (committed !== undefined && handStart !== undefined && committed >= handStart / 2);
    const equity = river ? 0 : Math.min(0.6, read.draws.outs * (view.street === "flop" ? 0.04 : 0.02));
    if (pot.toCall === 0) {
      const size = p.betFraction * potNow;
      if (cls === "monster" || cls === "strong") [intent, reason] = size >= me.stack * 0.7 ? [shove(l), "value-all-in"] : [wager(l, size), "value-bet"];
      else if (cls === "medium" && live <= 1 && aggressor) [intent, reason] = [wager(l, size * 0.75), "thin-value"];
      else if (cls === "draw" && aggressor && live <= 2 && !river) [intent, reason] = [wager(l, size), "semi-bluff"];
      else if (cls === "air" && aggressor && live === 1 && view.street === "flop" && !read.texture.flushPossible && !read.texture.straightPossible) [intent, reason] = [wager(l, potNow / 3), "continuation-bet"];
      else [intent, reason] = [passive(l), "check"];
    } else if (cls === "monster") [intent, reason] = spr <= 2 ? [shove(l), "raise-all-in"] : [wager(l, me.streetBet + pot.toCall + p.betFraction * (potNow + pot.toCall)), "value-raise"];
    else if (cls === "strong") [intent, reason] = [spr <= 1 ? shove(l) : callOr(l), "call-strong"];
    else if (potCommitted && cls !== "air") [intent, reason] = [callOr(l), "call-committed"];
    else if (cls === "medium" && pot.odds <= (river ? 0.25 : 0.3)) [intent, reason] = [callOr(l), "call-medium"];
    else if (cls === "weak" && pot.odds <= 0.2) [intent, reason] = [callOr(l), "call-weak"];
    else if (cls === "draw" && equity >= pot.odds) [intent, reason] = [callOr(l), "call-draw-odds"];
    else [intent, reason] = [passive(l), "fold"];
  }
  // Defence in depth: an illegal intent is replaced by check/fold and reported as corrected.
  const corrected = !isLegal(intent, l);
  if (corrected) intent = passive(l);
  return { intent, corrected, diagnostics: { policy: HUNTER_POLICY, policyVersion: HUNTER_POLICY_VERSION, street: view.street, mode, reason, position: me.position, players, raisesThisStreet: raises, aggressor, hand,
    effectiveBb: stacks.effectiveBb, atRisk: stacks.atRisk, opponents: stacks.opponents, potOdds: pot.odds, toCall: pot.toCall, winnable: pot.winnable,
    stackBb: r4(me.stack / bb), blindPressure: next && next.handsUntil <= 2 ? { nextBigBlind: next.bigBlind, handsUntil: next.handsUntil } : null, intent } };
}
