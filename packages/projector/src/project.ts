import type {
  AgentView,
  EventEnvelope,
  HandEvent,
  LegalActions,
  Occupant,
  Position,
  PublicSeat,
  SeatNo,
  SeatView,
  SpectatorView,
  Street,
} from "@arena/protocol";
import type { SourceSeat, TableProjectionSource, Viewer } from "./source";

/*
 * Allow-list projections. Every view is built field by field from the
 * source; nothing is spread or copied wholesale, so a field added to the
 * source can never reach a client or a prompt without a change here.
 */

function publicOccupant(o: SourceSeat["occupant"]): Occupant | null {
  if (!o) return null;
  return o.kind === "ai"
    ? { kind: "ai", label: o.label, modelId: o.modelId }
    : { kind: "human", displayName: o.displayName };
}

function publicSeat(s: SourceSeat): PublicSeat {
  return {
    seat: s.seat,
    occupant: publicOccupant(s.occupant),
    status: s.status,
    connected: s.connected,
    stack: s.stack,
    streetBet: s.streetBet,
    inHand: s.inHand,
    hasCards: s.inHand && s.holeCards !== null,
    shownCards: s.shownCards ? [s.shownCards[0], s.shownCards[1]] : null,
  };
}

function copyLegal(l: LegalActions): LegalActions {
  return {
    seat: l.seat,
    toCall: l.toCall,
    canFold: l.canFold,
    canCheck: l.canCheck,
    call: l.call ? { amount: l.call.amount, allIn: l.call.allIn } : null,
    bet: l.bet ? { min: l.bet.min, max: l.bet.max } : null,
    raise: l.raise ? { min: l.raise.min, max: l.raise.max } : null,
  };
}

function publicTable(src: TableProjectionSource) {
  return {
    tableId: src.tableId,
    tableName: src.tableName,
    status: src.status,
    stateVersion: src.stateVersion,
    handId: src.handId,
    handNo: src.handNo,
    street: src.street,
    buttonSeat: src.buttonSeat,
    smallBlind: src.smallBlind,
    bigBlind: src.bigBlind,
    board: [...src.board],
    pots: src.pots.map((p) => ({ amount: p.amount, eligibleSeats: [...p.eligibleSeats] })),
    actionTo: src.actionTo,
    turnDeadlineAt: src.turnDeadlineAt,
    seats: src.seats.map(publicSeat),
  };
}

/** A human is dealt into the current hand. */
export function humanDealtIn(src: TableProjectionSource): boolean {
  return src.seats.some((s) => s.dealtIn && s.occupant?.kind === "human");
}

/** A viewer whose user holds a seat at this table. */
export function viewerIsSeated(src: TableProjectionSource, viewer: Viewer): boolean {
  return viewer.userId !== null && src.seats.some((s) => s.occupant?.kind === "human" && s.occupant.userId === viewer.userId);
}

/**
 * Hole-card cam: only when the table allows it, no human is dealt into this
 * hand, and the viewer does not hold a seat at this table.
 */
export function holeCamPermitted(src: TableProjectionSource, viewer: Viewer): boolean {
  return src.holeCamAllowed && src.handId !== null && !humanDealtIn(src) && !viewerIsSeated(src, viewer);
}

export function projectForSpectator(src: TableProjectionSource, viewer: Viewer): SpectatorView {
  const holeCam = holeCamPermitted(src, viewer)
    ? src.seats
        .filter((s) => s.inHand && s.holeCards)
        .map((s) => ({ seat: s.seat, cards: [s.holeCards![0], s.holeCards![1]] as [string, string] }))
    : null;
  return { ...publicTable(src), role: "spectator", holeCam };
}

export function projectForSeat(src: TableProjectionSource, seat: SeatNo): SeatView {
  const own = src.seats.find((s) => s.seat === seat);
  if (!own) throw new Error(`No seat ${seat}`);
  return {
    ...publicTable(src),
    role: "player",
    you: {
      seat,
      holeCards: own.holeCards ? [own.holeCards[0], own.holeCards[1]] : null,
      legal: src.legal && src.legal.seat === seat ? copyLegal(src.legal) : null,
    },
  };
}

/**
 * Seat positions for the dealt-in seats, clockwise from the button. Heads-up
 * the button is also the small blind and is labelled BTN.
 */
export function positions(dealt: SeatNo[], button: SeatNo): Map<SeatNo, Position> {
  const sorted = [...dealt].sort((a, b) => a - b);
  const start = sorted.indexOf(button);
  const order = start < 0 ? sorted : [...sorted.slice(start), ...sorted.slice(0, start)];
  const labels: Record<number, Position[]> = {
    2: ["BTN", "BB"],
    3: ["BTN", "SB", "BB"],
    4: ["BTN", "SB", "BB", "CO"],
    5: ["BTN", "SB", "BB", "HJ", "CO"],
    6: ["BTN", "SB", "BB", "UTG", "HJ", "CO"],
  };
  const names = labels[order.length] ?? ["BTN", "SB", "BB", ...Array<Position>(Math.max(0, order.length - 5)).fill("MP"), "HJ", "CO"];
  return new Map(order.map((seat, i) => [seat, names[i]!]));
}

/**
 * The model's view of its own seat. Same information a human in that seat
 * would have, minus every way of identifying opponents: no names, no model
 * IDs, no human/AI distinction. History comes only from public events.
 */
export function projectForAgent(src: TableProjectionSource, seat: SeatNo): AgentView {
  const own = src.seats.find((s) => s.seat === seat);
  if (!own?.holeCards || !src.legal || src.legal.seat !== seat || !src.street || src.buttonSeat === null) {
    throw new Error(`Seat ${seat} has no decision to make`);
  }
  const dealt = src.seats.filter((s) => s.dealtIn).map((s) => s.seat);
  const pos = positions(dealt, src.buttonSeat);

  return {
    handNo: src.handNo,
    smallBlind: src.smallBlind,
    bigBlind: src.bigBlind,
    street: src.street,
    board: [...src.board],
    pots: src.pots.map((p) => ({ amount: p.amount, eligibleSeats: [...p.eligibleSeats] })),
    you: {
      seat,
      position: pos.get(seat)!,
      stack: own.stack,
      streetBet: own.streetBet,
      holeCards: [own.holeCards[0], own.holeCards[1]],
    },
    seats: src.seats
      .filter((s) => s.dealtIn && s.seat !== seat)
      .map((s) => ({
        seat: s.seat,
        position: pos.get(s.seat)!,
        stack: s.stack,
        streetBet: s.streetBet,
        status: s.status === "all_in" ? ("all_in" as const) : s.inHand ? ("active" as const) : ("folded" as const),
      })),
    history: publicHistory(src.handEvents),
    legal: copyLegal(src.legal),
  };
}

/** Street-by-street public action history of the current hand. */
export function publicHistory(events: EventEnvelope[]): AgentView["history"] {
  const history: AgentView["history"] = [{ street: "preflop", board: [], actions: [] }];
  for (const env of events) {
    if (env.visibility.kind !== "public") continue;
    const e = env.event as HandEvent;
    if (e.type === "StreetDealt") history.push({ street: e.street as Street, board: [...e.board], actions: [] });
    if (e.type === "ActionTaken") {
      history[history.length - 1]!.actions.push({ seat: e.seat, action: e.action, streetBet: e.streetBet, allIn: e.allIn });
    }
  }
  return history;
}

/** Which envelopes a connection may receive. */
export function visibleTo(env: EventEnvelope, seat: SeatNo | null): boolean {
  return env.visibility.kind === "public" || (seat !== null && env.visibility.seat === seat);
}
