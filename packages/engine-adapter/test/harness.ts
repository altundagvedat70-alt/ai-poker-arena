import type { ActionIntent, Card, HandEvent, SeatNo } from "@arena/protocol";
import { EngineTable, type EmittedEvent } from "../src";

const RANKS = "23456789TJQKA";
const SUITS = "shdc";

/** Engine card code: (rank << 2) | suit, ranks 2..A, suits s, h, d, c. */
export function cardCode(card: Card): number {
  const rank = RANKS.indexOf(card[0]!);
  const suit = SUITS.indexOf(card[1]!);
  if (rank < 0 || suit < 0) throw new Error(`Bad card ${card}`);
  return (rank << 2) | suit;
}

export const FULL_DECK: Card[] = Array.from({ length: 52 }, (_, code) => `${RANKS[code >> 2]}${SUITS[code & 3]}`);

/**
 * A random source that makes the engine's Fisher-Yates shuffle produce
 * exactly `order` (padded with the unused cards). It inverts the shuffle:
 * for each position from the end, pick the draw that swaps the wanted card in.
 */
export function stackedRandom(order: Card[]): () => number {
  const wanted = [...order, ...FULL_DECK.filter((c) => !order.includes(c))].map(cardCode);
  if (new Set(wanted).size !== 52) throw new Error("Stacked deck has duplicate cards");
  const working = FULL_DECK.map(cardCode);
  const draws: number[] = [];
  for (let i = 51; i > 0; i--) {
    const j = working.indexOf(wanted[i]!);
    draws.push((j + 0.5) / (i + 1));
    [working[i], working[j]] = [working[j]!, working[i]!];
  }
  let k = 0;
  // Draws past the shuffle (the engine's hand ID) get a neutral value.
  return () => (k < draws.length ? draws[k++]! : 0.5);
}

/**
 * Deck order for a hand: hole cards are dealt one at a time in ascending
 * seat order over the seats receiving cards, then burn-flop, burn-turn,
 * burn-river.
 */
export function deckFor(hole: Partial<Record<SeatNo, [Card, Card]>>, board: Card[] = []): Card[] {
  const seats = Object.keys(hole)
    .map(Number)
    .sort((a, b) => a - b);
  const order: Card[] = [];
  for (const round of [0, 1]) for (const seat of seats) order.push(hole[seat]![round]!);
  const used = new Set([...order, ...board]);
  const burns = FULL_DECK.filter((c) => !used.has(c)).slice(0, 3);
  const [f1, f2, f3, turn, river] = board;
  if (board.length > 0) order.push(burns[0]!, f1!, f2!, f3!);
  if (turn) order.push(burns[1]!, turn);
  if (river) order.push(burns[2]!, river);
  return order;
}

export const SEED = "0".repeat(64);

export class Scenario {
  readonly table: EngineTable;
  readonly log: EmittedEvent[] = [];
  private clock = 1_000;
  private handCount = 0;

  /** `stacks[i]` is seat i's stack, or null for an empty seat. */
  constructor(stacks: (number | null)[], blinds: { sb: number; bb: number } = { sb: 50, bb: 100 }, maxSeats = 6) {
    this.table = new EngineTable({ smallBlind: blinds.sb, bigBlind: blinds.bb, maxSeats });
    stacks.forEach((stack, seat) => {
      if (stack !== null) this.table.sit(seat, `p${seat}`, stack, this.tick());
    });
  }

  tick(): number {
    return (this.clock += 10);
  }

  deal(hole?: Partial<Record<SeatNo, [Card, Card]>>, board: Card[] = []): EmittedEvent[] {
    const random = hole ? stackedRandom(deckFor(hole, board)) : undefined;
    const events = this.table.startHand(`hand-${++this.handCount}`, SEED, this.tick(), { random });
    this.log.push(...events);
    return events;
  }

  act(seat: SeatNo, intent: ActionIntent): EmittedEvent[] {
    const events = this.table.act(seat, intent, "test", this.tick());
    this.log.push(...events);
    return events;
  }

  /** Apply `intent` for whoever is to act, asserting it is `seat`. */
  expectTurn(seat: SeatNo): void {
    const legal = this.table.legalActions();
    if (legal?.seat !== seat) throw new Error(`Expected seat ${seat} to act, got ${legal?.seat ?? "nobody"}`);
  }

  /** Check or call until the hand ends. */
  checkDown(): void {
    for (let guard = 0; guard < 200 && this.table.handInProgress; guard++) {
      const legal = this.table.legalActions()!;
      this.act(legal.seat, legal.canCheck ? { kind: "check" } : { kind: "call" });
    }
  }

  stack(seat: SeatNo): number {
    return this.table.playerForTests(seat)?.stack ?? 0;
  }

  events<T extends HandEvent["type"]>(type: T): Extract<HandEvent, { type: T }>[] {
    return this.log.map((e) => e.event).filter((e): e is Extract<HandEvent, { type: T }> => e.type === type);
  }

  last<T extends HandEvent["type"]>(type: T): Extract<HandEvent, { type: T }> {
    const all = this.events(type);
    if (all.length === 0) throw new Error(`No ${type} event`);
    return all[all.length - 1]!;
  }
}
