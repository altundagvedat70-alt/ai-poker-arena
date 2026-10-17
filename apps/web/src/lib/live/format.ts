import type { ActionSource } from "@arena/protocol";

const chipsFmt = new Intl.NumberFormat("en-US");

export function chips(n: number): string {
  return chipsFmt.format(n);
}

export function signedChips(n: number): string {
  return `${n > 0 ? "+" : n < 0 ? "−" : "±"}${chipsFmt.format(Math.abs(n))}`;
}

/** Costs are fractions of a cent: show enough digits to be meaningful. */
export function usd(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  if (n === 0) return "$0";
  if (n < 0.0001) return `$${n.toFixed(6)}`;
  if (n < 0.01) return `$${n.toFixed(5)}`;
  return `$${n.toFixed(4)}`;
}

export function seconds(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;
}

const RANKS: Record<string, string> = { A: "Ace", K: "King", Q: "Queen", J: "Jack", T: "Ten", "9": "Nine", "8": "Eight", "7": "Seven", "6": "Six", "5": "Five", "4": "Four", "3": "Three", "2": "Two" };
const SUITS: Record<string, string> = { s: "spades", h: "hearts", d: "diamonds", c: "clubs" };

export function cardName(card: string): string {
  return `${RANKS[card[0] ?? ""] ?? card[0]} of ${SUITS[card[1] ?? ""] ?? card[1]}`;
}

export function rankGlyph(card: string): string {
  const r = card[0] ?? "";
  return r === "T" ? "10" : r;
}

/** Short model name for a seat plate: "Claude Haiku 5.5" → kept; drops the family when the label repeats it. */
export function shortLabel(label: string): string {
  return label.length > 22 ? `${label.slice(0, 21)}…` : label;
}

export function sourceLabel(source: ActionSource): string | null {
  switch (source) {
    case "model":
      return null;
    case "corrected":
      return "amount corrected";
    case "fallback_timeout":
      return "timeout fallback";
    case "fallback_invalid":
      return "invalid-reply fallback";
    case "fallback_error":
      return "error fallback";
    case "fallback_budget":
      return "budget fallback";
    case "auto":
      return "auto-check";
    default:
      return source.replace(/_/g, " ");
  }
}

export function isFallback(source: ActionSource): boolean {
  return source.startsWith("fallback_");
}

export function actionVerb(action: string, chipsAdded: number, streetBet: number, allIn: boolean): string {
  if (allIn) return `all-in ${chips(streetBet)}`;
  switch (action) {
    case "fold":
      return "folds";
    case "check":
      return "checks";
    case "call":
      return `calls ${chips(chipsAdded)}`;
    case "bet":
      return `bets ${chips(streetBet)}`;
    case "raise":
      return `raises to ${chips(streetBet)}`;
    default:
      return action;
  }
}
