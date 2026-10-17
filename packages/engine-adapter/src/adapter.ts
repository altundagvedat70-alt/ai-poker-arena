import {
  ActionType,
  PlayerStatus,
  PokerEngine,
  calculateTotalChips,
  Street as EngineStreet,
  type Action,
  type GameState,
  type Player,
  type TableConfig,
} from "@pokertools/engine";
import type {
  ActionIntent,
  ActionKind,
  ActionSource,
  Card,
  HandEvent,
  LegalActions,
  Pot,
  SeatNo,
  Street,
  Visibility,
} from "@arena/protocol";
import { evaluateStrings } from "@pokertools/evaluator";
import { createSeededRandom, seedCommitment, type HandSeed } from "./rng";

export const ENGINE_ID = "@pokertools/engine@2.1.0";

export interface EngineTableConfig {
  smallBlind: number;
  bigBlind: number;
  maxSeats: number;
}

export interface EngineSeatView {
  seat: SeatNo;
  playerId: string;
  stack: number;
  streetBet: number;
  /** Dealt into the current (or just-finished) hand. */
  dealt: boolean;
  status: "active" | "folded" | "all_in" | "out";
  holeCards: [Card, Card] | null;
  shownCards: [Card, Card] | null;
}

export interface EngineView {
  handNo: number;
  handInProgress: boolean;
  street: Street | null;
  board: Card[];
  pots: Pot[];
  actionTo: SeatNo | null;
  buttonSeat: SeatNo | null;
  /** Stacks + bets + pots: constant through a hand. */
  totalChips: number;
  seats: EngineSeatView[];
}

export interface BlindPlan {
  buttonSeat: SeatNo;
  smallBlindSeat: SeatNo | null;
  bigBlindSeat: SeatNo;
}

export interface StartHandOptions {
  /** Replaces the seeded source; only for tests and the PokerKit oracle. */
  random?: () => number;
  /** Replay a stored hand with its recorded blind positions. */
  blinds?: BlindPlan;
}

export interface EmittedEvent {
  visibility: Visibility;
  event: HandEvent;
}

/** An intent the engine would reject. Never reaches the engine. */
export class IllegalIntentError extends Error {
  constructor(
    message: string,
    readonly code: "NOT_YOUR_TURN" | "NO_HAND" | "ILLEGAL_ACTION" | "AMOUNT_OUT_OF_RANGE",
  ) {
    super(message);
    this.name = "IllegalIntentError";
  }
}

/** The engine disagreed with our legal-action model: an adapter bug, never a user error. */
export class EngineDisagreementError extends Error {
  constructor(message: string, override readonly cause: unknown) {
    super(message);
    this.name = "EngineDisagreementError";
  }
}

interface HandContext {
  handId: string;
  seed: HandSeed;
  startStacks: Map<SeatNo, number>;
}

const STREETS: Record<EngineStreet, Street> = {
  [EngineStreet.PREFLOP]: "preflop",
  [EngineStreet.FLOP]: "flop",
  [EngineStreet.TURN]: "turn",
  [EngineStreet.RIVER]: "river",
  [EngineStreet.SHOWDOWN]: "showdown",
};

const failClosedRandom = (): number => {
  throw new Error("Engine drew randomness outside a seeded hand");
};

/**
 * Single-table wrapper around @pokertools/engine. Owns the engine instance,
 * seeds each hand, computes legal actions in our own terms, and converts
 * engine transitions into domain events. Only the table actor talks to it.
 */
export class EngineTable {
  private engine: PokerEngine;
  private random: () => number = failClosedRandom;
  private now = 0;
  private hand: HandContext | null = null;
  private lastBigBlindSeat: SeatNo | null = null;
  private buttonSeat: SeatNo | null = null;
  private readonly engineConfig: TableConfig;

  constructor(readonly config: EngineTableConfig) {
    this.engineConfig = {
      smallBlind: config.smallBlind,
      bigBlind: config.bigBlind,
      maxPlayers: config.maxSeats,
      // Indirection so each hand can install its own seeded source.
      randomProvider: () => this.random(),
      rakePercent: 0,
      validateIntegrity: true,
    };
    this.engine = new PokerEngine(this.engineConfig, () => this.now);
  }

  /**
   * The engine's full state, every hole card and the deck included. For tests
   * and the PokerKit oracle only: application code uses `view()` and the
   * projectors (enforced by test/boundaries.test.ts).
   */
  get rawStateForTests(): GameState {
    return this.engine.state;
  }

  private get state(): GameState {
    return this.engine.state;
  }

  get currentHandId(): string | null {
    return this.hand?.handId ?? null;
  }

  get handInProgress(): boolean {
    const s = this.state;
    return this.hand !== null && s.winners === null;
  }

  /**
   * Engine state in the arena's own terms, for the table actor. Contains
   * every seat's hole cards: server-internal, like the engine state itself.
   */
  view(): EngineView {
    const s = this.state;
    const seats: EngineSeatView[] = [];
    for (const p of s.players) {
      if (!p) continue;
      const dealt = p.hand !== null && p.hand.length === 2 && p.hand.every((c) => c !== null);
      const cards = dealt ? holeCards(p) : null;
      seats.push({
        seat: p.seat,
        playerId: p.id,
        stack: p.stack,
        streetBet: s.currentBets.get(p.seat) ?? 0,
        dealt,
        status:
          p.status === PlayerStatus.ACTIVE
            ? "active"
            : p.status === PlayerStatus.ALL_IN
              ? "all_in"
              : p.status === PlayerStatus.FOLDED
                ? "folded"
                : "out",
        holeCards: cards,
        shownCards: cards && (p.shownCards?.length ?? 0) === 2 ? cards : null,
      });
    }
    return {
      handNo: s.handNumber,
      handInProgress: this.handInProgress,
      street: this.hand ? STREETS[s.street] : null,
      board: [...s.board] as Card[],
      pots: potsOf(s),
      actionTo: this.handInProgress ? s.actionTo : null,
      buttonSeat: this.buttonSeat,
      totalChips: calculateTotalChips(s),
      seats,
    };
  }

  /** Raw engine player (hole cards included). Tests and tools only, like `rawStateForTests`. */
  playerForTests(seat: SeatNo): Player | null {
    return this.state.players[seat] ?? null;
  }

  seatOf(playerId: string): SeatNo | null {
    const index = this.state.players.findIndex((p) => p?.id === playerId);
    return index === -1 ? null : index;
  }

  sit(seat: SeatNo, playerId: string, stack: number, at: number): void {
    this.now = at;
    this.engine.sit(seat, playerId, playerId, stack);
  }

  /**
   * Rebuy or top-up between hands, applied immediately. The engine's own
   * ADD_CHIPS defers chips to the next deal, but its deal check counts only
   * current stacks, so a busted heads-up player's rebuy could never be dealt
   * (finding G3). Re-seating at the same seat keeps the rotation intact.
   */
  rebuy(playerId: string, amount: number, at: number): void {
    if (this.handInProgress) throw new Error("rebuy() is only allowed between hands");
    if (!Number.isInteger(amount) || amount <= 0) throw new Error(`Invalid rebuy amount ${amount}`);
    const seat = this.seatOf(playerId);
    if (seat === null) throw new Error(`${playerId} is not seated`);
    const stack = this.state.players[seat]!.stack;
    this.now = at;
    this.engine.stand(playerId);
    this.engine.sit(seat, playerId, playerId, stack + amount);
  }

  /**
   * Remove a player who is not in the current hand (between hands, or seated
   * but not dealt in) and return the chips leaving the table.
   *
   * Players dealt into a hand are never stood mid-hand: the engine's
   * out-of-turn stand refunds a folded leaver's unmatched bet and can strand
   * chips on the placeholder seat (finding G2). The table actor instead folds
   * the leaver in turn and stands them once the hand has settled.
   */
  stand(playerId: string, at: number): { seat: SeatNo; cashOut: number } | null {
    const seat = this.seatOf(playerId);
    if (seat === null) return null;
    const p = this.state.players[seat]!;
    if (this.handInProgress && p.hand !== null) {
      throw new Error("stand() is not allowed for a player dealt into the hand in progress");
    }
    const cashOut = p.stack + p.pendingAddOn;
    this.now = at;
    this.engine.stand(playerId);
    return { seat, cashOut };
  }

  /** At least two seated players with chips who are not sitting out. */
  canStartHand(): boolean {
    if (this.handInProgress) return false;
    const ready = this.state.players.filter((p) => p && p.stack > 0 && !p.isSittingOut);
    return ready.length >= 2;
  }

  /**
   * Deal the next hand from `seed`. Blind positions come from the rotation
   * (see planBlinds), or from `options.blinds` when replaying a stored hand.
   */
  startHand(handId: string, seed: HandSeed, at: number, options: StartHandOptions = {}): EmittedEvent[] {
    if (this.handInProgress) throw new Error("Cannot start a hand while one is in progress");
    const headsUp = this.eligibleSeats().length === 2;
    const forced = options.blinds;
    const plan = forced ? (headsUp ? null : forced) : this.planBlinds();
    if (forced && headsUp) {
      // Heads-up the engine makes the previous big blind the button; set it so.
      this.resetUndoChain(null, forced.buttonSeat);
    } else {
      this.resetUndoChain(plan ? (plan.smallBlindSeat! - 2 + this.config.maxSeats * 2) % this.config.maxSeats : null);
    }
    this.random = options.random ?? createSeededRandom(seed);
    this.now = at;
    const prev = this.state;
    this.engine.deal();
    // The engine only draws randomness during the deal. Anything later is a bug.
    this.random = failClosedRandom;
    const next = this.state;

    const expectedBigBlind = (plan ?? forced)?.bigBlindSeat;
    if (expectedBigBlind !== undefined && next.bigBlindSeat !== expectedBigBlind) {
      throw new EngineDisagreementError(
        `Planned big blind at seat ${expectedBigBlind}, engine chose ${next.bigBlindSeat}`,
        null,
      );
    }
    // Heads-up the engine's own rule applies: the button posts the small blind.
    this.buttonSeat = plan ? plan.buttonSeat : forced ? forced.buttonSeat : (next.buttonSeat ?? 0);
    this.lastBigBlindSeat = next.bigBlindSeat;

    // Stacks come from before the deal: if every player is all-in from the
    // blinds, the deal itself settles the hand and `next` is already paid out.
    const startStacks = new Map<SeatNo, number>();
    const seats: { seat: SeatNo; stack: number }[] = [];
    for (const p of next.players) {
      if (!p || p.hand === null) continue;
      const before = prev.players[p.seat]!;
      const stack = before.stack + before.pendingAddOn;
      startStacks.set(p.seat, stack);
      seats.push({ seat: p.seat, stack });
    }
    const smallBlindSeat = plan ? plan.smallBlindSeat : headsUp ? this.buttonSeat : null;
    const posts: { seat: SeatNo; blind: "small" | "big"; amount: number }[] = [];
    const post = (seat: SeatNo | null, blind: "small" | "big", nominal: number) => {
      const stack = seat === null ? undefined : startStacks.get(seat);
      if (seat !== null && stack !== undefined && stack > 0) posts.push({ seat, blind, amount: Math.min(nominal, stack) });
    };
    post(smallBlindSeat, "small", next.smallBlind);
    post(next.bigBlindSeat, "big", next.bigBlind);
    this.hand = { handId, seed, startStacks };

    const events: EmittedEvent[] = [
      pub({
        type: "HandStarted",
        handId,
        handNo: next.handNumber,
        buttonSeat: this.buttonSeat,
        smallBlindSeat,
        bigBlindSeat: next.bigBlindSeat,
        smallBlind: next.smallBlind,
        bigBlind: next.bigBlind,
        seats,
        seedCommitment: seedCommitment(seed, handId),
      }),
      pub({ type: "BlindsPosted", posts }),
    ];
    for (const p of next.players) {
      if (!p || p.hand === null) continue;
      events.push({
        visibility: { kind: "seat", seat: p.seat },
        event: { type: "HoleCardsDealt", seat: p.seat, cards: holeCards(p) },
      });
    }
    // Blinds can put everyone all-in, so the deal itself may run the board out.
    const handBaseline: GameState = { ...prev, board: [], pots: [], winners: null, actionTo: null, actionHistory: [] };
    events.push(...this.diff(handBaseline, next, null));
    return events;
  }

  legalActions(): LegalActions | null {
    const s = this.state;
    if (!this.handInProgress || s.actionTo === null) return null;
    const seat = s.actionTo;
    const p = s.players[seat];
    if (!p || p.status !== PlayerStatus.ACTIVE) return null;

    const currentBet = engineCurrentBet(s);
    const playerBet = s.currentBets.get(seat) ?? 0;
    const owed = Math.max(0, currentBet - playerBet);
    const maxTo = playerBet + p.stack;
    const toCall = Math.min(owed, p.stack);

    const hasActed = s.actionHistory.some(
      (r) =>
        r.street === s.street &&
        r.seat === seat &&
        [ActionType.CHECK, ActionType.CALL, ActionType.BET, ActionType.RAISE].includes(r.action.type),
    );
    // TDA rule 47: an incomplete raise does not reopen action to a player who already acted.
    // And a wager nobody can respond to is not offered: the engine would only return it.
    const someoneCanRespond = s.players.some(
      (o) => o && o.seat !== seat && o.status === PlayerStatus.ACTIVE && o.stack + (s.currentBets.get(o.seat) ?? 0) > currentBet,
    );
    const raiseRights = (!hasActed || owed >= s.lastRaiseAmount) && someoneCanRespond;

    let bet: LegalActions["bet"] = null;
    let raise: LegalActions["raise"] = null;
    if (currentBet === 0 && p.stack > 0) {
      bet = { min: Math.min(s.bigBlind, maxTo), max: maxTo };
    } else if (currentBet > 0 && maxTo > currentBet && raiseRights) {
      raise = { min: Math.min(s.minRaise, maxTo), max: maxTo };
    }

    return {
      seat,
      toCall,
      // Folding when checking is free is not offered (as in PokerKit and most
      // online rooms). It gives nothing away, and when every opponent is
      // all-in it can strand a side pot that the engine refuses to settle.
      canFold: owed > 0,
      canCheck: owed === 0,
      call: owed > 0 ? { amount: toCall, allIn: toCall === p.stack } : null,
      bet,
      raise,
    };
  }

  /** Apply an intent for the seat to act. Throws IllegalIntentError before touching the engine. */
  act(seat: SeatNo, intent: ActionIntent, source: ActionSource, at: number): EmittedEvent[] {
    const legal = this.legalActions();
    if (!legal) throw new IllegalIntentError("No action is pending", "NO_HAND");
    if (legal.seat !== seat) throw new IllegalIntentError(`Seat ${legal.seat} is to act, not ${seat}`, "NOT_YOUR_TURN");
    const p = this.state.players[seat]!;
    const { action, kind } = toEngineAction(p.id, intent, legal);

    const prev = this.state;
    this.now = at;
    try {
      this.engine.act(action);
    } catch (error) {
      throw new EngineDisagreementError(
        `Engine rejected ${JSON.stringify(intent)} that our legal set allowed: ${(error as Error).message}`,
        error,
      );
    }
    return this.diff(prev, this.state, { seat, kind, source });
  }

  /**
   * True when the only sensible option is to check: every opponent is all-in
   * or folded and nothing is owed. The actor applies the check itself rather
   * than asking a player or model to decide.
   */
  static isNoDecision(legal: LegalActions): boolean {
    return legal.canCheck && legal.bet === null && legal.raise === null;
  }

  /**
   * The intent a timeout or fallback applies: check when free, otherwise fold.
   * It never puts chips in the pot.
   */
  passiveIntent(): ActionIntent {
    return this.legalActions()?.canCheck ? { kind: "check" } : { kind: "fold" };
  }

  /** Logical dealer button for the current or last hand (may differ from the engine's). */
  get dealerButton(): SeatNo | null {
    return this.buttonSeat;
  }

  /**
   * Settle by TDA rules when the engine does not (finding G5). The engine
   * builds a pot boundary at every contribution level, including a folded
   * player's, so a pot with one set of eligible players can be split in
   * fragments that are each rounded separately: in a multi-way split, one
   * winner can get an odd chip that belongs to another.
   *
   * Here the pots are built only at live players' contribution levels (dead
   * money falls into them), each goes to the best eligible hand, and its odd
   * chips go one at a time to its winners clockwise from the button. If the
   * engine's stacks differ, they are corrected, but only when the winners and
   * the chip total agree; anything else is an engine disagreement, not
   * something to patch.
   */
  private enforceTdaSettlement(s: GameState): GameState {
    const hand = this.hand!;
    const players = [...hand.startStacks.keys()].map((seat) => s.players[seat]!);
    const live = players.filter((p) => p.status !== PlayerStatus.FOLDED);
    if (live.length < 2 || s.board.length < 5) return s; // uncontested: nothing to split

    const board = [...s.board];
    const score = new Map(live.map((p) => [p.seat, evaluateStrings([...(p.hand as string[]), ...board])]));
    const contrib = new Map(players.map((p) => [p.seat, p.totalInvestedThisHand]));
    const button = this.buttonSeat ?? 0;
    const max = this.config.maxSeats;
    const clockwise = (a: SeatNo, b: SeatNo) => ((a - button - 1 + max) % max) - ((b - button - 1 + max) % max);

    const awards = new Map<SeatNo, number>();
    const levels = [...new Set(live.map((p) => contrib.get(p.seat)!))].sort((a, b) => a - b);
    let previous = 0;
    levels.forEach((level, i) => {
      const top = i === levels.length - 1;
      let amount = 0;
      for (const c of contrib.values()) amount += (top ? c : Math.min(c, level)) - Math.min(c, previous);
      const eligible = live.filter((p) => contrib.get(p.seat)! >= level);
      const best = Math.min(...eligible.map((p) => score.get(p.seat)!));
      const winners = eligible.filter((p) => score.get(p.seat) === best).map((p) => p.seat).sort(clockwise);
      const share = Math.floor(amount / winners.length);
      const odd = amount % winners.length;
      winners.forEach((seat, j) => awards.set(seat, (awards.get(seat) ?? 0) + share + (j < odd ? 1 : 0)));
      previous = level;
    });

    const expected = new Map(players.map((p) => [p.seat, hand.startStacks.get(p.seat)! - contrib.get(p.seat)! + (awards.get(p.seat) ?? 0)]));
    if (players.every((p) => p.stack === expected.get(p.seat))) return s;

    const engineWinners = new Set(s.winners!.filter((w) => w.amount > 0).map((w) => w.seat));
    const ourWinners = new Set([...awards].filter(([, a]) => a > 0).map(([seat]) => seat));
    const total = (xs: Iterable<number>) => [...xs].reduce((a, b) => a + b, 0);
    const sameWinners = engineWinners.size === ourWinners.size && [...ourWinners].every((x) => engineWinners.has(x));
    if (!sameWinners || total(players.map((p) => p.stack)) !== total(expected.values())) {
      throw new EngineDisagreementError(
        `Settlement differs beyond odd-chip rounding: engine ${JSON.stringify(players.map((p) => [p.seat, p.stack]))}, TDA ${JSON.stringify([...expected])}`,
        null,
      );
    }

    const snapshot = this.engine.snapshot;
    const firstWin = (seat: SeatNo) => s.winners!.find((w) => w.seat === seat);
    this.engine = PokerEngine.restore({
      ...snapshot,
      config: this.engineConfig,
      previousStates: [],
      players: snapshot.players.map((p) => (p && expected.has(p.seat) ? { ...p, stack: expected.get(p.seat)! } : p)),
      winners: [...ourWinners]
        .sort(clockwise)
        .map((seat) => ({ seat, amount: awards.get(seat)!, hand: firstWin(seat)?.hand ?? null, handRank: firstWin(seat)?.handRank ?? null })),
    });
    (this.engine as unknown as { timeProvider: () => number }).timeProvider = () => this.now;
    return this.engine.state;
  }

  /** Seats that can be dealt in: seated with chips (the actor keeps sitting-out players out of the engine). */
  private eligibleSeats(): SeatNo[] {
    return this.state.players.filter((p): p is Player => !!p && p.stack > 0 && !p.isSittingOut).map((p) => p.seat);
  }

  /**
   * Blind positions for three or more players: the "moving big blind" variant
   * (GAME-STATE-DESIGN.md §3, rule R1-R5).
   *
   *  R1 The big blind advances exactly one eligible player clockwise per hand.
   *  R2 The small blind is the eligible player immediately before the big blind,
   *     so every hand has a live small and big blind (no dead blinds).
   *  R3 The button is the eligible player immediately before the small blind.
   *  R4 First hand at a table: button on the lowest eligible seat, blinds follow.
   *  R5 Heads-up (exactly two eligible) uses the engine's rule instead: the
   *     button posts the small blind and is the previous hand's big blind.
   *
   * The engine's own dead-button rule advances the button by seat index, which
   * with empty seats makes one player post the big blind several hands in a
   * row (finding G1), so it is not used.
   */
  private planBlinds(): BlindPlan | null {
    const eligible = this.eligibleSeats();
    if (eligible.length < 3) return null;
    const after = (seat: SeatNo) => eligible.find((s) => s > seat) ?? eligible[0]!;
    const before = (seat: SeatNo) => [...eligible].reverse().find((s) => s < seat) ?? eligible[eligible.length - 1]!;

    if (this.lastBigBlindSeat === null) {
      const buttonSeat = eligible[0]!;
      const smallBlindSeat = after(buttonSeat);
      return { buttonSeat, smallBlindSeat, bigBlindSeat: after(smallBlindSeat) };
    }
    const bigBlindSeat = after(this.lastBigBlindSeat);
    const smallBlindSeat = before(bigBlindSeat);
    return { buttonSeat: before(smallBlindSeat), smallBlindSeat, bigBlindSeat };
  }

  private resetUndoChain(engineButtonBeforeMove: SeatNo | null, headsUpButton?: SeatNo): void {
    // The engine keeps prior states for undo, and each one references its own
    // predecessors, so a long-running table would retain every state forever.
    // Rebuilding from a history-free snapshot at each hand bounds memory.
    const snapshot = this.engine.snapshot;
    this.engine = PokerEngine.restore({
      ...snapshot,
      config: this.engineConfig,
      previousStates: [],
      // The engine moves the button one seat index on deal and puts the small
      // blind on the next index, so this places the small blind where planned.
      buttonSeat: engineButtonBeforeMove ?? snapshot.buttonSeat,
      ...(headsUpButton !== undefined ? { bigBlindSeat: headsUpButton } : {}),
    });
    // `restore` builds a default time provider; reattach ours.
    (this.engine as unknown as { timeProvider: () => number }).timeProvider = () => this.now;
  }

  private diff(
    prev: GameState,
    nextState: GameState,
    acted: { seat: SeatNo; kind: "fold" | "check" | "call" | "bet" | "raise"; source: ActionSource } | null,
  ): EmittedEvent[] {
    let next = nextState;
    const events: EmittedEvent[] = [];

    const newRecords = next.actionHistory.slice(prev.actionHistory.length);
    const returned = new Map<SeatNo, number>();
    for (const record of newRecords) {
      if (record.action.type === ActionType.UNCALLED_BET_RETURNED) {
        const seat = record.seat ?? this.seatOf(record.action.playerId);
        if (seat !== null) returned.set(seat, (returned.get(seat) ?? 0) + record.action.amount);
      }
    }

    if (acted) {
      const before = prev.players[acted.seat]!;
      const after = next.players[acted.seat];
      // When this action ends the betting, the engine may return an uncalled
      // excess in the same transition; the action itself still put it in.
      const chipsAdded =
        (after?.totalInvestedThisHand ?? before.totalInvestedThisHand) -
        before.totalInvestedThisHand +
        (returned.get(acted.seat) ?? 0);
      const streetBet = (prev.currentBets.get(acted.seat) ?? 0) + Math.max(chipsAdded, 0);
      const kind = classifyAction(prev, acted.kind, streetBet);
      const stackAfter = before.stack - Math.max(chipsAdded, 0);
      events.push(
        pub({
          type: "ActionTaken",
          seat: acted.seat,
          action: kind,
          chipsAdded: Math.max(chipsAdded, 0),
          streetBet,
          allIn: chipsAdded > 0 && stackAfter === 0,
          stackAfter,
          source: acted.source,
        }),
      );
    }

    for (const [seat, amount] of returned) events.push(pub({ type: "UncalledBetReturned", seat, amount }));

    const newCards = next.board.slice(prev.board.length) as Card[];
    let boardSoFar = prev.board.slice() as Card[];
    while (newCards.length > 0) {
      const count = boardSoFar.length === 0 ? 3 : 1;
      const cards = newCards.splice(0, count);
      boardSoFar = [...boardSoFar, ...cards];
      const street = boardSoFar.length === 3 ? "flop" : boardSoFar.length === 4 ? "turn" : "river";
      events.push(pub({ type: "StreetDealt", street, cards, board: boardSoFar }));
    }

    if (JSON.stringify(potsOf(prev)) !== JSON.stringify(potsOf(next)) && potsOf(next).length > 0) {
      events.push(pub({ type: "PotsUpdated", pots: potsOf(next) }));
    }

    const ended = prev.winners === null && next.winners !== null;
    if (ended && this.hand) {
      next = this.enforceTdaSettlement(next);
      const shown = next.players
        .filter((p): p is Player => !!p && p.hand !== null && (p.shownCards?.length ?? 0) === 2)
        .map((p) => ({ seat: p.seat, cards: holeCards(p) }));
      if (shown.length > 0) events.push(pub({ type: "Showdown", hands: shown }));

      const net: { seat: SeatNo; amount: number }[] = [];
      const stacks: { seat: SeatNo; stack: number }[] = [];
      for (const [seat, start] of this.hand.startStacks) {
        const p = next.players[seat];
        const stack = p ? p.stack : 0;
        net.push({ seat, amount: stack - start });
        stacks.push({ seat, stack });
      }
      events.push(
        pub({
          type: "HandEnded",
          handId: this.hand.handId,
          winners: next.winners!.map((w) => ({
            seat: w.seat,
            amount: w.amount,
            handRank: w.handRank,
            bestHand: (w.hand as Card[] | null) ?? null,
          })),
          net,
          stacks,
          seed: this.hand.seed,
        }),
      );
    } else if (next.actionTo !== null && next.winners === null) {
      const turnMoved =
        next.actionTo !== prev.actionTo || next.street !== prev.street || acted?.seat === prev.actionTo;
      if (turnMoved) events.push(pub({ type: "TurnStarted", seat: next.actionTo, street: STREETS[next.street] }));
    }

    return events;
  }
}

function pub(event: HandEvent): EmittedEvent {
  return { visibility: { kind: "public" }, event };
}

function holeCards(p: Player): [Card, Card] {
  const [a, b] = p.hand ?? [];
  if (!a || !b) throw new Error(`Seat ${p.seat} has no visible hole cards`);
  return [a, b];
}

/** Mirrors the engine's rule: preflop the price is never below the big blind. */
function engineCurrentBet(s: GameState): number {
  let max = 0;
  for (const bet of s.currentBets.values()) max = Math.max(max, bet);
  return s.street === EngineStreet.PREFLOP ? Math.max(max, s.bigBlind) : max;
}

/**
 * Pots for display. Adjacent engine pots with the same eligible players are
 * one pot (finding G5: the engine also splits at folded players' levels).
 */
function potsOf(s: GameState): Pot[] {
  const pots: Pot[] = [];
  for (const p of s.pots) {
    if (p.amount <= 0) continue;
    const eligibleSeats = [...p.eligibleSeats].sort((a, b) => a - b);
    const last = pots[pots.length - 1];
    if (last && last.eligibleSeats.join() === eligibleSeats.join()) last.amount += p.amount;
    else pots.push({ amount: p.amount, eligibleSeats });
  }
  return pots;
}

function classifyAction(prev: GameState, requested: ActionKind, streetBet: number): ActionKind {
  if (requested === "fold" || requested === "check") return requested;
  const currentBet = engineCurrentBet(prev);
  if (streetBet <= currentBet) return "call";
  return currentBet === 0 ? "bet" : "raise";
}

function toEngineAction(
  playerId: string,
  intent: ActionIntent,
  legal: LegalActions,
): { action: Action; kind: ActionKind } {
  const illegal = (why: string, code: IllegalIntentError["code"] = "ILLEGAL_ACTION") => {
    throw new IllegalIntentError(why, code);
  };
  const inRange = (amount: number, range: { min: number; max: number }) => {
    if (amount < range.min || amount > range.max) {
      illegal(`Amount ${amount} outside [${range.min}, ${range.max}]`, "AMOUNT_OUT_OF_RANGE");
    }
  };

  switch (intent.kind) {
    case "fold":
      if (!legal.canFold) illegal("Cannot fold when checking is free");
      return { action: { type: ActionType.FOLD, playerId }, kind: "fold" };
    case "check":
      if (!legal.canCheck) illegal("Cannot check facing a bet");
      return { action: { type: ActionType.CHECK, playerId }, kind: "check" };
    case "call":
      if (!legal.call) illegal("Nothing to call");
      return { action: { type: ActionType.CALL, playerId }, kind: "call" };
    case "bet":
      if (!legal.bet) illegal(legal.raise ? "Facing a bet: raise instead of bet" : "Betting is not available");
      inRange(intent.amount, legal.bet!);
      return { action: { type: ActionType.BET, playerId, amount: intent.amount }, kind: "bet" };
    case "raise":
      if (!legal.raise) illegal(legal.bet ? "No bet to raise: bet instead" : "Raising is not available");
      inRange(intent.amount, legal.raise!);
      return { action: { type: ActionType.RAISE, playerId, amount: intent.amount }, kind: "raise" };
    case "all_in":
      if (legal.raise) return { action: { type: ActionType.RAISE, playerId, amount: legal.raise.max }, kind: "raise" };
      if (legal.bet) return { action: { type: ActionType.BET, playerId, amount: legal.bet.max }, kind: "bet" };
      if (legal.call?.allIn) return { action: { type: ActionType.CALL, playerId }, kind: "call" };
      return illegal("All-in is not available: betting is closed to this seat");
  }
}
