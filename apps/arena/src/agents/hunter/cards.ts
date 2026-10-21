/*
 * Card arithmetic for the Hunter baseline. Two separate questions are answered here:
 *
 *  - absolute: what is the best five-card poker hand (standard ranking, checked against the engine's
 *    showdown evaluator by tests), and
 *  - relative: how strong is that holding strategically, given what the hole cards actually add over
 *    the board, the board's texture and any draws. The relative classes are heuristics, not
 *    equity calculations, and make no claim of game-theoretic optimality.
 *
 * Pure functions of public/own cards only. No randomness.
 */

export const RANKS = "23456789TJQKA";
export type Card = string;
const rank = (c: Card) => RANKS.indexOf(c[0]!) + 2;
const suit = (c: Card) => c[1]!;

export const CATEGORIES = ["High Card", "One Pair", "Two Pair", "Three of a Kind", "Straight", "Flush", "Full House", "Four of a Kind", "Straight Flush"] as const;
export type Category = (typeof CATEGORIES)[number];
/** Best hand among the given cards: category index into CATEGORIES and tie-break ranks, highest first. */
export interface HandValue { category: number; ranks: number[] }

/** Highest straight top among distinct ranks (ace also plays low), or 0. */
function straightTop(ranks: Iterable<number>): number {
  const set = new Set(ranks);
  if (set.has(14)) set.add(1);
  for (let top = 14; top >= 5; top--) if ([0, 1, 2, 3, 4].every(i => set.has(top - i))) return top;
  return 0;
}

/** Standard poker ranking of the best five cards (or all of them, if fewer than five). */
export function evaluate(cards: readonly Card[]): HandValue {
  if (cards.length < 1 || cards.length > 7 || new Set(cards).size !== cards.length) throw new Error("Invalid card set");
  const bySuit = new Map<string, number[]>();
  for (const c of cards) bySuit.set(suit(c), [...(bySuit.get(suit(c)) ?? []), rank(c)]);
  const flushRanks = [...bySuit.values()].find(r => r.length >= 5)?.sort((a, b) => b - a);
  if (flushRanks) { const sf = straightTop(flushRanks); if (sf) return { category: 8, ranks: [sf] }; }
  const counts = new Map<number, number>();
  for (const c of cards) counts.set(rank(c), (counts.get(rank(c)) ?? 0) + 1);
  // Groups ordered by size, then rank: e.g. [[3,9],[2,13],[1,14]].
  const groups = [...counts.entries()].map(([r, n]) => [n, r] as const).sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  const kickers = (exclude: number[], n: number) => [...counts.keys()].filter(r => !exclude.includes(r)).sort((a, b) => b - a).slice(0, n);
  if (groups[0]![0] === 4) return { category: 7, ranks: [groups[0]![1], ...kickers([groups[0]![1]], 1)] };
  const trips = groups.filter(g => g[0] === 3).map(g => g[1]), pairs = groups.filter(g => g[0] === 2).map(g => g[1]);
  if (trips.length && (trips.length > 1 || pairs.length)) return { category: 6, ranks: [trips[0]!, trips.length > 1 ? trips[1]! : pairs[0]!] };
  if (flushRanks) return { category: 5, ranks: flushRanks.slice(0, 5) };
  const st = straightTop(counts.keys());
  if (st) return { category: 4, ranks: [st] };
  if (trips.length) return { category: 3, ranks: [trips[0]!, ...kickers([trips[0]!], 2)] };
  if (pairs.length >= 2) return { category: 2, ranks: [pairs[0]!, pairs[1]!, ...kickers([pairs[0]!, pairs[1]!], 1)] };
  if (pairs.length) return { category: 1, ranks: [pairs[0]!, ...kickers([pairs[0]!], 3)] };
  return { category: 0, ranks: kickers([], 5) };
}
/** How many leading ranks define each category's made hand (the rest are kickers). */
const MADE_RANKS = [1, 1, 2, 1, 1, 5, 2, 1, 1] as const;
export function compare(a: HandValue, b: HandValue): number {
  if (a.category !== b.category) return a.category - b.category;
  for (let i = 0; i < Math.max(a.ranks.length, b.ranks.length); i++) if ((a.ranks[i] ?? 0) !== (b.ranks[i] ?? 0)) return (a.ranks[i] ?? 0) - (b.ranks[i] ?? 0);
  return 0;
}

/** Preflop strength: Bill Chen's published scoring heuristic (a ranking aid, not an equity figure). */
export function chenScore(hole: readonly [Card, Card]): number {
  const [hi, lo] = [rank(hole[0]), rank(hole[1])].sort((a, b) => b - a) as [number, number];
  const points = (r: number) => r === 14 ? 10 : r === 13 ? 8 : r === 12 ? 7 : r === 11 ? 6 : r / 2;
  let score = points(hi);
  if (hi === lo) return Math.max(5, Math.ceil(score * 2));
  if (suit(hole[0]) === suit(hole[1])) score += 2;
  const gap = hi - lo - 1;
  score -= gap === 0 ? 0 : gap === 1 ? 1 : gap === 2 ? 2 : gap === 3 ? 4 : 5;
  if (gap <= 1 && hi < 12) score += 1;
  return Math.ceil(score);
}
export type PreflopCategory = "premium" | "strong" | "playable" | "speculative" | "weak";
export function preflopCategory(hole: readonly [Card, Card]): PreflopCategory {
  const s = chenScore(hole);
  return s >= 12 ? "premium" : s >= 9 ? "strong" : s >= 7 ? "playable" : s >= 5 ? "speculative" : "weak";
}

export interface Texture { paired: boolean; doublePaired: boolean; trips: boolean; flushPossible: boolean; monotone: boolean; straightPossible: boolean; highCard: number }
/** Public board texture. `straightPossible`: some two ranks complete a straight with the board. */
export function texture(board: readonly Card[]): Texture {
  const counts = new Map<number, number>(), suits = new Map<string, number>();
  for (const c of board) { counts.set(rank(c), (counts.get(rank(c)) ?? 0) + 1); suits.set(suit(c), (suits.get(suit(c)) ?? 0) + 1); }
  const multiples = [...counts.values()].filter(n => n >= 2), maxSuit = Math.max(0, ...suits.values());
  const ranks = new Set(board.map(rank)); if (ranks.has(14)) ranks.add(1);
  let straightPossible = false;
  for (let top = 5; top <= 14; top++) if ([0, 1, 2, 3, 4].filter(i => ranks.has(top - i)).length >= 3) straightPossible = true;
  return { paired: multiples.length >= 1, doublePaired: multiples.length >= 2, trips: [...counts.values()].some(n => n >= 3), flushPossible: maxSuit >= 3, monotone: board.length >= 3 && maxSuit === board.length, straightPossible, highCard: Math.max(0, ...board.map(rank)) };
}

export type RelativeClass = "monster" | "strong" | "medium" | "weak" | "draw" | "air";
export interface Draws { flush: boolean; openEnded: boolean; gutshot: boolean; outs: number }
export interface PostflopRead {
  absolute: { category: Category; ranks: number[] };
  /** The hole cards change the absolute hand compared with the board alone. */
  holeContributes: boolean;
  /** The best hand is entirely on the board (both players would share it). */
  boardOnly: boolean;
  /** Two pair in which one pair is the board's own, so a hole pair was counterfeited or never mattered. */
  counterfeited: boolean;
  /** How the hole cards pair up: pocket over/under the board, top/middle/bottom pair, or none. */
  pair: "overpair" | "top" | "second" | "bottom" | "underpair" | "none";
  kicker: number;
  draws: Draws;
  texture: Texture;
  relative: RelativeClass;
}

/** Ranks that, added once, would make a straight that uses at least one hole card. */
function straightOuts(hole: readonly Card[], board: readonly Card[]): number[] {
  const all = new Set([...hole, ...board].map(rank)), boardOnly = new Set(board.map(rank));
  const outs: number[] = [];
  for (let r = 2; r <= 14; r++) {
    if (all.has(r)) continue;
    const withR = [...all, r], boardWithR = [...boardOnly, r];
    if (straightTop(withR) > straightTop(all) && straightTop(withR) > straightTop(boardWithR)) outs.push(r);
  }
  return outs;
}

/** Strategic read of a postflop holding (three to five board cards). */
export function readPostflop(hole: readonly [Card, Card], board: readonly Card[]): PostflopRead {
  if (board.length < 3 || board.length > 5) throw new Error("Postflop needs three to five board cards");
  const all = [...hole, ...board], value = evaluate(all), boardValue = evaluate(board), tex = texture(board);
  const boardRanks = [...new Set(board.map(rank))].sort((a, b) => b - a), [h1, h2] = [rank(hole[0]), rank(hole[1])].sort((a, b) => b - a) as [number, number];
  // On a five-card board an equal best hand means the hole cards play no part.
  const boardOnly = board.length === 5 && compare(value, boardValue) === 0;
  // Contribution means a better category or different made ranks, not merely an added kicker.
  const made = (v: HandValue) => v.ranks.slice(0, MADE_RANKS[v.category]);
  const holeContributes = !boardOnly && (value.category > boardValue.category || made(value).join() !== made(boardValue).join());
  const paired = (r: number) => boardRanks.includes(r);
  const pocket = h1 === h2;
  const pairRank = pocket ? h1 : paired(h1) ? h1 : paired(h2) ? h2 : 0;
  const pair: PostflopRead["pair"] = pocket ? (h1 > boardRanks[0]! ? "overpair" : h1 < boardRanks.at(-1)! ? "underpair" : paired(h1) ? "top" : "second")
    : pairRank === 0 ? "none" : pairRank === boardRanks[0] ? "top" : pairRank === boardRanks[1] ? "second" : "bottom";
  const kicker = pocket || pairRank === 0 ? Math.max(h1, h2) : pairRank === h1 ? h2 : h1;
  // Counterfeit: two pair whose lower made pair comes from the board alone, or a pair beaten by two board pairs.
  const boardPairs = boardRanks.filter(r => board.filter(c => rank(c) === r).length >= 2);
  const counterfeited = value.category === 2 && (boardPairs.length >= 2 || (boardPairs.length === 1 && value.ranks.slice(0, 2).includes(boardPairs[0]!)));
  const suits = new Map<string, number>(); for (const c of all) suits.set(suit(c), (suits.get(suit(c)) ?? 0) + 1);
  const flushDraw = board.length < 5 && value.category < 5 && [...suits.entries()].some(([s, n]) => n === 4 && hole.some(c => suit(c) === s));
  const sOuts = board.length < 5 && value.category < 4 ? straightOuts(hole, board) : [];
  const seen = new Set(all);
  const outRanks = sOuts.reduce((n, r) => n + [..."shdc"].filter(s => !seen.has(`${RANKS[r - 2]}${s}`)).length, 0);
  const draws: Draws = { flush: flushDraw, openEnded: sOuts.length >= 2, gutshot: sOuts.length === 1, outs: Math.min(15, (flushDraw ? 9 : 0) + outRanks - (flushDraw && sOuts.length ? sOuts.length : 0)) };

  let relative: RelativeClass;
  const holeBoth = pocket ? paired(h1) : paired(h1) && paired(h2);
  if (boardOnly) relative = "weak";
  else if (value.category >= 4 && holeContributes) relative = tex.paired && value.category < 6 ? "strong" : "monster";
  else if (value.category === 3) relative = pocket ? "monster" : kicker >= 10 ? "strong" : "medium"; // set vs trips on a paired board
  else if (value.category === 2 && !counterfeited && holeBoth) relative = "monster";
  else if (pair === "overpair") relative = "strong";
  else if (pair === "top") relative = kicker >= 10 || value.category === 2 ? "strong" : "medium";
  else if (pair === "second") relative = "medium";
  else if (pair === "bottom" || pair === "underpair") relative = "weak";
  // The board's own made hand with an ace or king kicker from the hole still has showdown value.
  else if (!holeContributes && value.category >= 1 && kicker >= 13) relative = "weak";
  else relative = "air";
  // Wet boards devalue one-pair hands; draws upgrade air.
  if ((relative === "strong" || relative === "medium") && value.category <= 2 && (tex.monotone || (tex.flushPossible && tex.straightPossible && board.length === 5))) relative = relative === "strong" ? "medium" : "weak";
  if ((relative === "air" || relative === "weak") && draws.outs >= 8) relative = "draw";
  return { absolute: { category: CATEGORIES[value.category]!, ranks: value.ranks }, holeContributes, boardOnly, counterfeited, pair, kicker, draws, texture: tex, relative };
}
