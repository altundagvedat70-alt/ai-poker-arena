/*
 * Table geometry, in percent of the stage box. The same anchors place the
 * seats (CSS) and the flight paths of cards and chips (animation layer), so
 * animations start and end exactly where the elements are drawn.
 *
 * "wide": desktop and landscape. "tall": phones in portrait, seat 0 at the
 * bottom (6 o'clock) and the others clockwise, as UI-UX-DIRECTION.md §4.
 */

export type Layout = "wide" | "tall";
export interface Point {
  x: number;
  y: number;
}

export const SEAT_ANCHORS: Record<Layout, Point[]> = {
  wide: [
    { x: 34, y: 89 },
    { x: 10.5, y: 50 },
    { x: 34, y: 11 },
    { x: 66, y: 11 },
    { x: 89.5, y: 50 },
    { x: 66, y: 89 },
  ],
  tall: [
    { x: 50, y: 87 },
    { x: 17, y: 72 },
    { x: 17, y: 28 },
    { x: 50, y: 13 },
    { x: 83, y: 28 },
    { x: 83, y: 72 },
  ],
};

export const CENTER: Point = { x: 50, y: 50 };
/** Where the dealer's deck sits (cards fly from here). */
export const DECK: Record<Layout, Point> = { wide: { x: 50, y: 33 }, tall: { x: 50, y: 37 } };
export const POT: Record<Layout, Point> = { wide: { x: 50, y: 64 }, tall: { x: 50, y: 60 } };

const lerp = (a: Point, b: Point, t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** The seat's bet line: a third of the way from the seat to the center. */
export function betAnchor(layout: Layout, seat: number): Point {
  return lerp(SEAT_ANCHORS[layout][seat] ?? CENTER, CENTER, layout === "wide" ? 0.42 : 0.5);
}

/** The dealer button sits beside the bet line, offset toward the table's long axis. */
export function buttonAnchor(layout: Layout, seat: number): Point {
  const bet = betAnchor(layout, seat);
  const seatPoint = SEAT_ANCHORS[layout][seat] ?? CENTER;
  const side = seatPoint.x <= 50 ? 1 : -1;
  if (layout === "wide") return { x: bet.x + 5.5 * side, y: bet.y + (seatPoint.y > 50 ? 3 : -3) };
  // Tall: beside the seat, clear of the board and the pot readout.
  if (seatPoint.x === 50) {
    const near = lerp(seatPoint, CENTER, 0.3);
    return { x: near.x + 16, y: near.y };
  }
  return { x: seatPoint.x + (seatPoint.x < 50 ? 24 : -24), y: seatPoint.y + (seatPoint.y > 50 ? 5 : -5) };
}

export function toPx(p: Point, size: { width: number; height: number }): Point {
  return { x: (p.x / 100) * size.width, y: (p.y / 100) * size.height };
}
