import type { HandEvent, SeatNo, Visibility } from "@arena/protocol";
import type { Viewer } from "./source";

/** Who held each seat in a completed hand (from its participants). */
export type CompletedHandSeat = { seat: SeatNo; occupant: { kind: "ai" } | { kind: "human"; userId: string } };

/**
 * Events of a completed hand as a given viewer may replay them
 * (PRODUCT-SPEC.md §6.3): public events, cards shown at showdown, every AI's
 * hole cards, and a human's own hole cards only to that human. A human's
 * mucked cards are never revealed to anyone else.
 */
export function projectCompletedHand(
  events: { visibility: Visibility; event: HandEvent }[],
  seats: CompletedHandSeat[],
  viewer: Viewer,
): HandEvent[] {
  if (!events.some((e) => e.event.type === "HandEnded")) {
    throw new Error("Only completed hands can be replayed");
  }
  const bySeat = new Map(seats.map((s) => [s.seat, s.occupant]));
  return events
    .filter(({ visibility }) => {
      if (visibility.kind === "public") return true;
      const occupant = bySeat.get(visibility.seat);
      if (!occupant) return false;
      return occupant.kind === "ai" || (viewer.userId !== null && occupant.userId === viewer.userId);
    })
    .map(({ event }) => structuredClone(event));
}
