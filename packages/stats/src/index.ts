import type { HandEvent, SeatNo } from "@arena/protocol";

/** Per-seat facts about one hand, stored with the participant for later aggregation. */
export interface ParticipantFlags {
  seat: SeatNo;
  /** Voluntarily put chips in preflop (call, bet or raise; blinds and checks don't count). */
  vpip: boolean;
  /** Raised preflop (including all-in raises). */
  pfr: boolean;
  sawFlop: boolean;
  wentToShowdown: boolean;
  wonAtShowdown: boolean;
  /** Postflop action counts, for aggression factor and frequency. */
  postflop: { bets: number; raises: number; calls: number; checks: number; folds: number };
}

/**
 * Derive participant flags from a hand's public events. Actions the table
 * applied on a player's behalf because there was no decision ("auto") are
 * not counted as play.
 */
export function participantFlags(events: HandEvent[]): ParticipantFlags[] {
  const started = events.find((e) => e.type === "HandStarted");
  if (!started || started.type !== "HandStarted") return [];
  const flags = new Map<SeatNo, ParticipantFlags>(
    started.seats.map((s) => [
      s.seat,
      {
        seat: s.seat,
        vpip: false,
        pfr: false,
        sawFlop: false,
        wentToShowdown: false,
        wonAtShowdown: false,
        postflop: { bets: 0, raises: 0, calls: 0, checks: 0, folds: 0 },
      },
    ]),
  );

  const folded = new Set<SeatNo>();
  let street: "preflop" | "postflop" = "preflop";
  let flopSeen = false;

  for (const e of events) {
    if (e.type === "StreetDealt" && e.street === "flop") {
      flopSeen = true;
      street = "postflop";
      for (const f of flags.values()) if (!folded.has(f.seat)) f.sawFlop = true;
    }
    if (e.type !== "ActionTaken") continue;
    const f = flags.get(e.seat);
    if (!f) continue;
    if (e.action === "fold") folded.add(e.seat);
    if (e.source === "auto") continue;
    if (street === "preflop") {
      if (e.action === "call" || e.action === "bet" || e.action === "raise") f.vpip = true;
      if (e.action === "raise" || e.action === "bet") f.pfr = true;
    } else {
      const key = ({ bet: "bets", raise: "raises", call: "calls", check: "checks", fold: "folds" } as const)[e.action];
      f.postflop[key]++;
    }
  }

  const ended = events.find((e) => e.type === "HandEnded");
  const remaining = [...flags.keys()].filter((s) => !folded.has(s));
  // A showdown happened when two or more players were still in at the end.
  if (flopSeen && remaining.length >= 2 && ended?.type === "HandEnded") {
    const winners = new Set(ended.winners.map((w) => w.seat));
    for (const seat of remaining) {
      const f = flags.get(seat)!;
      f.wentToShowdown = true;
      f.wonAtShowdown = winners.has(seat);
    }
  }
  return [...flags.values()];
}
