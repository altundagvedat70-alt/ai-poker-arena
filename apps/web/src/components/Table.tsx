"use client";

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { ActionSource, HandResult, PublicSeat, RosterEntry, SpectatorView } from "@arena/protocol";
import type { Cue } from "@/lib/live/animation";
import { chips, seconds, signedChips, sourceLabel, usd } from "@/lib/live/format";
import { DECK, POT, SEAT_ANCHORS, betAnchor, buttonAnchor, toPx, type Layout, type Point } from "@/lib/live/geometry";
import type { SeatTelemetry } from "@/lib/live/reducer";
import { sigilFor } from "@/lib/live/sigil";
import { CardBack, CardSlot, ChipDisc, ChipStack, PlayingCard, Sigil, StreetArc, TimeoutArc } from "./primitives";

export interface DisplayedAction {
  handId: string | null;
  action: string;
  chipsAdded: number;
  streetBet: number;
  allIn: boolean;
  source: ActionSource;
  /** Changes with every action, to replay the badge's entrance. */
  key: number;
}

export interface Playing {
  cue: Cue;
  durationMs: number;
  id: number;
}

interface TableProps {
  view: SpectatorView | null;
  roster: RosterEntry[];
  playing: Playing | null;
  lastResult: HandResult | null;
  telemetry: Record<number, SeatTelemetry>;
  /** The latest action per seat, as displayed (committed with its animation). */
  actions: Record<number, DisplayedAction>;
  /** The signed-in player's own seat and private hole cards (from their seat projection only). */
  mySeat: number | null;
  myCards: [string, string] | null;
  /** Owner watching (owner-only channel): every seat's hidden cards in the hand on screen. */
  revealed?: Record<number, [string, string]> | null;
  serverOffsetMs: number;
  idleMessage: string | null;
  reducedMotion: boolean;
}

const pct = (p: Point): CSSProperties => ({ left: `${p.x}%`, top: `${p.y}%` });

function useStage(): [React.RefObject<HTMLDivElement | null>, { width: number; height: number; layout: Layout }] {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 960, height: 600, layout: "wide" as Layout });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth;
      const layout: Layout = width < 640 ? "tall" : "wide";
      setSize({ width, height: el.clientHeight, layout });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

export function Table(props: TableProps) {
  const { view, roster, playing, lastResult } = props;
  const [ref, stage] = useStage();
  const layout = stage.layout;
  const acting = view?.actionTo ?? null;
  // A result shows only once the *displayed* table has finished that hand (the log can run ahead of the animations).
  const handOver = Boolean(view && lastResult && view.handId === lastResult.handId && view.status !== "hand_in_progress");
  const winners = new Set(handOver && lastResult ? lastResult.winners.map((w) => w.seat) : []);
  const pot = view ? view.pots.reduce((a, p) => a + p.amount, 0) : 0;
  // Headline: everything in the middle this hand (collected pots plus this street's bets).
  const inPlay = pot + (view ? view.seats.reduce((a, s) => a + s.streetBet, 0) : 0);
  const bestCards = new Set(handOver && lastResult ? lastResult.winners.flatMap((w) => w.bestHand ?? []) : []);
  const showdown = handOver && lastResult !== null && lastResult.shown.length > 0;
  // The thinking clock starts when the displayed table hands the turn to a seat.
  const [turnSince, setTurnSince] = useState<number | null>(null);
  const turnKey = acting !== null && view ? `${view.handId}:${view.stateVersion}:${acting}` : null;
  const lastActing = useRef<string | null>(null);
  useEffect(() => {
    const key = acting !== null && view ? `${view.handId}:${acting}` : null;
    if (key !== lastActing.current) {
      lastActing.current = key;
      setTurnSince(key ? Date.now() : null);
    }
  }, [turnKey, acting, view]);
  const rimPoint = acting !== null ? SEAT_ANCHORS[layout][acting]! : null;

  return (
    <div ref={ref} className={`stage stage--${layout}`} data-layout={layout} data-testid="stage">
      <TableSurface layout={layout} rimPoint={rimPoint} />

      {/* Board and pot */}
      <div className="board" style={pct({ x: 50, y: layout === "wide" ? 48 : 47 })} aria-label="Community cards" data-testid="board">
        {Array.from({ length: 5 }, (_, i) => {
          const card = view?.board[i];
          const best = handOver && card ? bestCards.has(card) : false;
          return card ? (
            <PlayingCard key={`${view!.handId}-${card}`} card={card} size={layout === "wide" ? "lg" : "md"} highlight={best} dim={showdown && bestCards.size > 0 && !best} />
          ) : (
            <CardSlot key={`slot-${i}`} size={layout === "wide" ? "lg" : "md"} />
          );
        })}
      </div>
      <div className={`pot${handOver ? " pot--hidden" : ""}`} style={pct(POT[layout])} aria-live="polite" data-testid="pot">
        <svg className="pot__wire" viewBox="0 0 60 40" aria-hidden="true">
          <ellipse cx="30" cy="30" rx="22" ry="6" />
          <ellipse cx="30" cy="22" rx="22" ry="6" />
          <ellipse cx="30" cy="14" rx="22" ry="6" />
          <line x1="8" y1="14" x2="8" y2="30" />
          <line x1="52" y1="14" x2="52" y2="30" />
        </svg>
        <span className="pot__label">Pot</span>
        <span key={inPlay} className="pot__value num" data-testid="pot-value" data-pot={pot} data-total={inPlay}>
          {chips(inPlay)}
        </span>
        {inPlay !== pot && pot > 0 && <span className="pot__sides num">collected {chips(pot)}</span>}
        {view && view.pots.length > 1 && <span className="pot__sides num">{view.pots.map((p, i) => `${i === 0 ? "main" : `side ${i}`} ${chips(p.amount)}`).join(" · ")}</span>}
      </div>
      <div className="stage__street" style={pct({ x: 50, y: layout === "wide" ? 30 : 33 })}>
        <StreetArc street={view?.street ?? null} />
      </div>

      {/* Bet lines and the dealer button */}
      {view?.seats.map((s) =>
        s.streetBet > 0 ? (
          <div key={`bet-${s.seat}`} className="bet-line" style={pct(betAnchor(layout, s.seat))} data-testid={`bet-${s.seat}`} data-amount={s.streetBet}>
            <ChipStack amount={s.streetBet} />
          </div>
        ) : null,
      )}
      {view?.buttonSeat !== null && view?.buttonSeat !== undefined && (
        <div className="dealer-button" style={pct(buttonAnchor(layout, view.buttonSeat))} aria-label={`Dealer button: seat ${view.buttonSeat}`} data-testid="dealer-button" data-seat={view.buttonSeat}>
          D
        </div>
      )}

      {/* Seats */}
      {(view?.seats ?? placeholderSeats(roster)).map((s) => (
        <Seat
          key={s.seat}
          seat={s}
          layout={layout}
          roster={roster.find((r) => r.seat === s.seat) ?? null}
          acting={acting === s.seat}
          winner={winners.has(s.seat)}
          result={handOver && lastResult ? (lastResult.net.find((n) => n.seat === s.seat)?.amount ?? null) : null}
          telemetry={props.telemetry[s.seat] ?? null}
          action={view && props.actions[s.seat]?.handId === view.handId ? props.actions[s.seat]! : null}
          turnSince={acting === s.seat ? turnSince : null}
          bestCards={bestCards}
          mine={props.mySeat === s.seat && s.occupant?.kind === "human"}
          myCards={props.mySeat === s.seat && s.occupant?.kind === "human" ? props.myCards : null}
          peek={props.revealed?.[s.seat] ?? null}
          dimShown={showdown && !winners.has(s.seat)}
          deadlineAt={acting === s.seat ? (view?.turnDeadlineAt ?? null) : null}
          serverOffsetMs={props.serverOffsetMs}
          handRank={handOver && lastResult ? (lastResult.winners.find((w) => w.seat === s.seat)?.handRank ?? null) : null}
        />
      ))}

      {!props.reducedMotion && playing && <FlightLayer key={playing.id} playing={playing} layout={layout} size={stage} />}

      {handOver && lastResult && <ResultBanner result={lastResult} roster={roster} layout={layout} />}
      {props.idleMessage && (
        <div className="stage__idle" role="status">
          <p className="serif">{props.idleMessage}</p>
        </div>
      )}
    </div>
  );
}

function placeholderSeats(roster: RosterEntry[]): PublicSeat[] {
  return roster.map((r) => ({
    seat: r.seat,
    occupant: { kind: "ai", label: r.label, modelId: r.modelId },
    status: "waiting",
    connected: true,
    stack: 0,
    streetBet: 0,
    inHand: false,
    hasCards: false,
    shownCards: null,
  }));
}

/* ── Table surface: ceramic-glass slab with a polar grid and a rim light ── */

function TableSurface({ layout, rimPoint }: { layout: Layout; rimPoint: Point | null }) {
  const wide = layout === "wide";
  const w = wide ? 1000 : 600;
  const h = wide ? 600 : 930;
  const rx = wide ? 360 : 230;
  const ry = wide ? 205 : 360;
  const cx = w / 2;
  const cy = h / 2;
  return (
    <svg className="table-surface" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <radialGradient id={`slab-${layout}`} cx="50%" cy="45%" r="65%">
          <stop offset="0%" stopColor="#1b2027" />
          <stop offset="70%" stopColor="#11141a" />
          <stop offset="100%" stopColor="#0b0d10" />
        </radialGradient>
        <radialGradient id={`grid-fade-${layout}`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#fff" stopOpacity="1" />
          <stop offset="100%" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <mask id={`grid-mask-${layout}`}>
          <rect x="0" y="0" width={w} height={h} fill={`url(#grid-fade-${layout})`} />
        </mask>
        <clipPath id={`slab-clip-${layout}`}>
          <rect x={cx - rx} y={cy - ry} width={rx * 2} height={ry * 2} rx={wide ? ry : rx} />
        </clipPath>
        {/* Ceramic grain: a faint, static noise (procedural, original). */}
        <filter id={`grain-${layout}`} x="0" y="0" width="100%" height="100%">
          <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="7" result="noise" />
          <feColorMatrix type="matrix" values="0 0 0 0 0.91  0 0 0 0 0.89  0 0 0 0 0.85  0 0 0 0.05 0" />
        </filter>
        <linearGradient id={`sheen-${layout}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.07" />
          <stop offset="38%" stopColor="#ffffff" stopOpacity="0.012" />
          <stop offset="100%" stopColor="#000000" stopOpacity="0.18" />
        </linearGradient>
        <radialGradient id={`floor-${layout}`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#000" stopOpacity="0.55" />
          <stop offset="100%" stopColor="#000" stopOpacity="0" />
        </radialGradient>
      </defs>
      {/* Contact shadow under the slab */}
      <ellipse cx={cx} cy={cy + (wide ? 34 : 40)} rx={rx * 1.12} ry={ry * 1.08} fill={`url(#floor-${layout})`} />
      <rect x={cx - rx - 14} y={cy - ry - 14} width={(rx + 14) * 2} height={(ry + 14) * 2} rx={(wide ? ry : rx) + 14} className="table-surface__rim" />
      <rect x={cx - rx - 13} y={cy - ry - 13} width={(rx + 13) * 2} height={(ry + 13) * 2} rx={(wide ? ry : rx) + 13} className="table-surface__rim-edge" />
      <rect x={cx - rx} y={cy - ry} width={rx * 2} height={ry * 2} rx={wide ? ry : rx} fill={`url(#slab-${layout})`} className="table-surface__slab" />
      <g clipPath={`url(#slab-clip-${layout})`}>
        <rect x={cx - rx} y={cy - ry} width={rx * 2} height={ry * 2} filter={`url(#grain-${layout})`} />
        <rect x={cx - rx} y={cy - ry} width={rx * 2} height={ry * 2} fill={`url(#sheen-${layout})`} />
        <rect x={cx - rx + 3} y={cy - ry + 3} width={rx * 2 - 6} height={ry * 2 - 6} rx={(wide ? ry : rx) - 3} className="table-surface__inner" />
      </g>
      <g clipPath={`url(#slab-clip-${layout})`} mask={`url(#grid-mask-${layout})`} className="table-surface__grid">
        {[0.18, 0.34, 0.5, 0.66, 0.82, 1].map((k) => (
          <ellipse key={k} cx={cx} cy={cy} rx={rx * k} ry={ry * k} />
        ))}
        {Array.from({ length: 24 }, (_, i) => {
          const a = (i * Math.PI) / 12;
          return <line key={i} x1={cx} y1={cy} x2={cx + Math.cos(a) * rx * 1.2} y2={cy + Math.sin(a) * ry * 1.2} />;
        })}
      </g>
      {rimPoint !== null && (
        <>
          <defs>
            <radialGradient id={`rim-glow-${layout}`} gradientUnits="userSpaceOnUse" cx={(rimPoint.x / 100) * w} cy={(rimPoint.y / 100) * h} r={wide ? 230 : 240}>
              <stop offset="0%" stopColor="#fff" stopOpacity="1" />
              <stop offset="100%" stopColor="#fff" stopOpacity="0" />
            </radialGradient>
            <mask id={`rim-mask-${layout}`}>
              <rect x="0" y="0" width={w} height={h} fill={`url(#rim-glow-${layout})`} />
            </mask>
          </defs>
          <rect
            className="table-surface__rimlight"
            mask={`url(#rim-mask-${layout})`}
            x={cx - rx - 7}
            y={cy - ry - 7}
            width={(rx + 7) * 2}
            height={(ry + 7) * 2}
            rx={(wide ? ry : rx) + 7}
          />
        </>
      )}
    </svg>
  );
}

/* ── Seat plate ─────────────────────────────────────────────────────────── */

interface SeatProps {
  seat: PublicSeat;
  layout: Layout;
  roster: RosterEntry | null;
  acting: boolean;
  winner: boolean;
  result: number | null;
  telemetry: SeatTelemetry | null;
  action: DisplayedAction | null;
  turnSince: number | null;
  deadlineAt: number | null;
  serverOffsetMs: number;
  handRank: string | null;
  bestCards: Set<string>;
  dimShown: boolean;
  mine: boolean;
  myCards: [string, string] | null;
  /** Owner watching: this seat's hidden cards (owner-only channel). */
  peek: [string, string] | null;
}

function Seat(p: SeatProps) {
  const s = p.seat;
  const occ = s.occupant;
  const label = occ ? (occ.kind === "ai" ? occ.label : occ.displayName) : "Open seat";
  const modelId = occ?.kind === "ai" ? occ.modelId : null;
  const status = seatStatusText(s, p.acting);
  const anchor = SEAT_ANCHORS[p.layout][s.seat]!;
  // Hole cards sit toward the table, except for the side seats of the tall layout (outward, clear of the board).
  const outward = p.layout === "tall" && anchor.x !== 50;
  const cardsSide = (anchor.y > 50) !== outward ? "above" : "below";
  const hue = modelId && p.roster ? sigilFor(modelId, p.roster.family).color : "var(--bone)";
  const action = p.action;
  const actionText = action ? actionBadge(action) : null;
  return (
    <section
      className={`seat${occ?.kind === "human" ? " seat--human" : ""}${p.mine ? " seat--mine" : ""}${p.acting ? " seat--acting" : ""}${p.winner ? " seat--winner" : ""}${s.status === "folded" ? " seat--folded" : ""}${s.status === "all_in" ? " seat--allin" : ""} seat--cards-${cardsSide}`}
      style={{ ...pct(anchor), ["--hue" as string]: hue }}
      aria-label={`Seat ${s.seat}: ${label}, stack ${chips(s.stack)}${status ? `, ${status}` : ""}${actionText ? `, ${actionText}` : ""}`}
      data-testid={`seat-${s.seat}`}
      data-stack={s.stack}
      data-status={s.status}
    >
      <div className="seat__cards" data-testid={`seat-cards-${s.seat}`}>
        {s.shownCards
          ? s.shownCards.map((c) => <PlayingCard key={c} card={c} size="sm" highlight={p.winner && p.bestCards.has(c)} dim={p.dimShown} />)
          : p.myCards && s.hasCards
            ? p.myCards.map((c) => <PlayingCard key={c} card={c} size="md" />) // private: only this player's browser has them
            : p.peek && s.hasCards
              ? p.peek.map((c) => (
                  <span key={c} className="peek" data-testid={`peek-${s.seat}`}>
                    <PlayingCard card={c} size="sm" />
                  </span>
                )) // owner watching: hidden from everyone else
              : s.hasCards
              ? [0, 1].map((i) => <CardBack key={i} size="sm" />)
              : null}
      </div>
      <div className="seat__plate">
        {p.acting ? <span className="seat__toact">{p.mine ? "your turn" : "to act"}</span> : p.mine && <span className="seat__you">you</span>}
        <div className="seat__sigil">
          <span className="seat__disc" aria-hidden="true" />
          {occ?.kind === "ai" && modelId && p.roster ? <Sigil modelId={modelId} family={p.roster.family} size={p.layout === "wide" ? 44 : 26} thinking={p.acting} /> : <span className="seat__monogram">{label.slice(0, 1)}</span>}
          {p.acting && <ThinkingArc since={p.turnSince} deadlineAt={p.deadlineAt} offset={p.serverOffsetMs} size={p.layout === "wide" ? 60 : 38} />}
        </div>
        <div className="seat__body">
          <div className="seat__family">{occ?.kind === "human" ? (s.connected ? "Human player" : "Human · reconnecting") : (p.roster?.family ?? "")}</div>
          <div className="seat__name" title={modelId ?? undefined}>
            {label}
          </div>
          <div className="seat__stack num" data-testid={`stack-${s.seat}`}>
            {chips(s.stack)}
          </div>
          <div className="seat__status">
            {p.acting ? (
              <ThinkingLabel since={p.turnSince} />
            ) : p.result !== null && p.result !== 0 ? (
              <span className={p.result > 0 ? "pos" : "neg"}>{signedChips(p.result)}</span>
            ) : (
              status
            )}
          </div>
        </div>
      </div>
      {action && actionText && !p.acting && p.result === null && (
        <div key={action.key} className={`seat__action seat__action--${action.allIn ? "allin" : action.action}${action.source.startsWith("fallback_") ? " seat__action--fallback" : ""}`} data-testid={`action-${s.seat}`}>
          {actionText}
          {action.source.startsWith("fallback_") && <span className="seat__action-note">{sourceLabel(action.source)}</span>}
        </div>
      )}
      {p.telemetry && (p.telemetry.lastLatencyMs !== null || p.telemetry.lastCostUsd !== null) && (
        <div className="seat__telemetry num" aria-label="Last decision latency and cost">
          <span title="Last decision latency">{seconds(p.telemetry.lastLatencyMs)}</span>
          <span title="Last decision API cost">{usd(p.telemetry.lastCostUsd)}</span>
        </div>
      )}
      {p.winner && p.handRank && <div className="seat__rank serif">{p.handRank}</div>}
    </section>
  );
}

function actionBadge(a: DisplayedAction): string {
  if (a.allIn) return `All-in ${chips(a.streetBet)}`;
  switch (a.action) {
    case "fold":
      return "Fold";
    case "check":
      return "Check";
    case "call":
      return `Call ${chips(a.chipsAdded)}`;
    case "bet":
      return `Bet ${chips(a.streetBet)}`;
    case "raise":
      return `Raise ${chips(a.streetBet)}`;
    default:
      return a.action;
  }
}

function seatStatusText(s: PublicSeat, acting: boolean): string {
  if (acting) return "thinking";
  if (s.status === "folded") return "folded";
  if (s.status === "all_in") return "all-in";
  if (s.status === "sitting_out") return "sitting out";
  if (s.status === "busted") return "busted";
  if (s.status === "waiting") return "next hand";
  if (s.status === "reserved") return "joining next hand";
  return "";
}

function useNow(active: boolean, everyMs = 100): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [active, everyMs]);
  return now;
}

function ThinkingLabel({ since }: { since: number | null }) {
  const now = useNow(since !== null);
  return <span className="thinking num">thinking {since !== null ? (Math.max(0, now - since) / 1000).toFixed(1) : "0.0"} s</span>;
}

function ThinkingArc({ since, deadlineAt, offset, size }: { since: number | null; deadlineAt: number | null; offset: number; size: number }) {
  const now = useNow(true, 120);
  if (since === null || deadlineAt === null) return null;
  const deadline = deadlineAt - offset; // server clock → client clock
  const total = Math.max(1, deadline - since);
  return (
    <span className="seat__arc">
      <TimeoutArc progress={(now - since) / total} size={size} />
    </span>
  );
}

/* ── Result banner ──────────────────────────────────────────────────────── */

function ResultBanner({ result, roster, layout }: { result: HandResult; roster: RosterEntry[]; layout: Layout }) {
  const top = [...result.winners].sort((a, b) => b.amount - a.amount);
  return (
    <div className={`result-banner result-banner--${layout}`} style={pct(POT[layout])} role="status" data-testid="result-banner">
      <span className="result-banner__hand num">Hand #{result.handNo}</span>
      {top.map((w) => (
        <span key={w.seat} className="result-banner__winner">
          <span className="serif">{roster.find((r) => r.seat === w.seat)?.label ?? `Seat ${w.seat}`}</span> wins <span className="num pos">{chips(w.amount)}</span>
          {w.handRank && <em className="serif"> · {w.handRank}</em>}
        </span>
      ))}
    </div>
  );
}

/* ── Flight layer: the animation of the event being played ──────────────── */

interface Flight {
  key: string;
  kind: "chip" | "card" | "face" | "ripple" | "flare";
  from: Point;
  to: Point;
  /** Pixel offset added to `to` (board slots). */
  toOffset?: Point;
  /** For face-up cards: the card shown (public: dealt to the board or revealed at showdown). */
  card?: string;
  /** Chips: the amount moving, shown on the leading chip. */
  amount?: number;
  delay: number;
  fade?: boolean;
}

/** Pixel offset of board slot `i` from the board's center. */
function boardSlotOffset(layout: Layout, i: number): Point {
  const step = layout === "wide" ? 58 + 8 : 38 + 4;
  return { x: (i - 2) * step, y: 0 };
}
const BOARD_AT: Record<Layout, Point> = { wide: { x: 50, y: 48 }, tall: { x: 50, y: 47 } };

function flightsFor(cue: Cue, layout: Layout): Flight[] {
  const e = cue.event;
  const seatAt = (seat: number) => SEAT_ANCHORS[layout][seat] ?? { x: 50, y: 50 };
  switch (e.type) {
    case "HandStarted": {
      const dealt = e.seats.map((s) => s.seat); // the seats dealt in, from the event itself
      return [0, 1].flatMap((round) => dealt.map((seat, i) => ({ key: `deal-${round}-${seat}`, kind: "card" as const, from: DECK[layout], to: seatAt(seat), delay: (round * dealt.length + i) * 40 })));
    }
    case "BlindsPosted":
      return e.posts.map((p, i) => ({ key: `blind-${p.seat}`, kind: "chip" as const, from: seatAt(p.seat), to: betAnchor(layout, p.seat), delay: i * 60 }));
    case "ActionTaken":
      if (e.action === "fold") return [0, 1].map((i) => ({ key: `fold-${i}`, kind: "card" as const, from: seatAt(e.seat), to: { x: 50, y: 50 }, delay: i * 40, fade: true }));
      if (e.action === "check") return [{ key: "check", kind: "ripple", from: seatAt(e.seat), to: seatAt(e.seat), delay: 0 }];
      return [
        ...(e.chipsAdded > 0
          ? [0, 1, 2].map((k) => ({ key: `bet-${k}`, kind: "chip" as const, from: seatAt(e.seat), to: betAnchor(layout, e.seat), delay: k * 45, ...(k === 0 ? { amount: e.chipsAdded } : {}) }))
          : []),
        ...(e.action === "raise" || e.allIn ? [{ key: "flare", kind: "flare" as const, from: seatAt(e.seat), to: seatAt(e.seat), delay: 0 }] : []),
      ];
    case "UncalledBetReturned":
      return [{ key: "return", kind: "chip", from: betAnchor(layout, e.seat), to: seatAt(e.seat), delay: 0 }];
    case "StreetDealt": {
      const bets = (cue.before?.seats ?? []).filter((s) => s.streetBet > 0);
      const first = e.board.length - e.cards.length;
      return [
        ...bets.map((s, i) => ({ key: `sweep-${s.seat}`, kind: "chip" as const, from: betAnchor(layout, s.seat), to: POT[layout], delay: i * 30 })),
        ...e.cards.map((card, k) => ({ key: `board-${card}`, kind: "face" as const, card, from: DECK[layout], to: BOARD_AT[layout], toOffset: boardSlotOffset(layout, first + k), delay: 120 + k * 90 })),
      ];
    }
    case "Showdown":
      return e.hands.flatMap((h) => h.cards.map((card, k) => ({ key: `show-${card}`, kind: "face" as const, card, from: seatAt(h.seat), to: seatAt(h.seat), toOffset: { x: (k - 0.5) * 26, y: -46 }, delay: k * 80 })));
    case "HandEnded": {
      const bets = (cue.before?.seats ?? []).filter((s) => s.streetBet > 0);
      return [
        ...bets.map((s, i) => ({ key: `sweep-${s.seat}`, kind: "chip" as const, from: betAnchor(layout, s.seat), to: POT[layout], delay: i * 30 })),
        ...mergeWinners(e.winners).flatMap((w, i) => [0, 1, 2, 3].map((k) => ({ key: `award-${i}-${k}`, kind: "chip" as const, from: POT[layout], to: seatAt(w.seat), delay: 200 + k * 60 + i * 40, ...(k === 0 ? { amount: w.amount } : {}) }))),
      ];
    }
    default:
      return [];
  }
}

/** One award per winning seat (pot fragments summed). */
function mergeWinners(winners: { seat: number; amount: number }[]): { seat: number; amount: number }[] {
  const m = new Map<number, number>();
  for (const w of winners) m.set(w.seat, (m.get(w.seat) ?? 0) + w.amount);
  return [...m].map(([seat, amount]) => ({ seat, amount }));
}

function FlightLayer({ playing, layout, size }: { playing: Playing; layout: Layout; size: { width: number; height: number } }) {
  const flights = flightsFor(playing.cue, layout);
  const refs = useRef<(HTMLSpanElement | null)[]>([]);
  useLayoutEffect(() => {
    const travel = Math.max(120, playing.durationMs - 60);
    flights.forEach((f, i) => {
      const el = refs.current[i];
      if (!el) return;
      const a = toPx(f.from, size);
      const target = toPx(f.to, size);
      const b = { x: target.x + (f.toOffset?.x ?? 0), y: target.y + (f.toOffset?.y ?? 0) };
      if (f.kind === "ripple" || f.kind === "flare") {
        el.animate(
          [
            { transform: "translate(-50%, -50%) scale(0.6)", opacity: 0.9 },
            { transform: "translate(-50%, -50%) scale(1.8)", opacity: 0 },
          ],
          { duration: travel, easing: "cubic-bezier(.2,.7,.2,1)", fill: "forwards" },
        );
        return;
      }
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const lift = f.kind === "card" || f.kind === "face" ? -Math.min(60, Math.hypot(dx, dy) * 0.18) : -10;
      el.animate(
        [
          { transform: `translate(-50%, -50%) translate(0px, 0px) rotate(${f.kind === "card" ? -12 : 0}deg)`, opacity: 0 },
          { offset: 0.15, opacity: 1 },
          { transform: `translate(-50%, -50%) translate(${dx * 0.55}px, ${dy * 0.55 + lift}px) rotate(${f.kind === "card" ? 4 : 0}deg)`, opacity: 1 },
          { transform: `translate(-50%, -50%) translate(${dx}px, ${dy}px) rotate(0deg)`, opacity: f.fade ? 0 : 0.95 },
        ],
        { duration: Math.max(80, travel - f.delay), delay: f.delay, easing: "cubic-bezier(.25,.8,.25,1)", fill: "forwards" },
      );
    });
  });
  return (
    <div className="flight-layer" aria-hidden="true" data-testid="flight-layer" data-cue={playing.cue.event.type}>
      {flights.map((f, i) => {
        const a = toPx(f.from, size);
        return (
          <span key={f.key} ref={(el) => void (refs.current[i] = el)} className={`flight flight--${f.kind}`} style={{ left: a.x, top: a.y }}>
            {f.kind === "chip" ? (
              <>
                <ChipDisc tone="#E9E4D8" notches={4} size={18} />
                {f.amount !== undefined && <span className="flight__amount num">+{chips(f.amount)}</span>}
              </>
            ) : f.kind === "card" ? (
              <CardBack size="sm" />
            ) : f.kind === "face" && f.card ? (
              <PlayingCard card={f.card} size={layout === "wide" ? "lg" : "md"} />
            ) : null}
          </span>
        );
      })}
    </div>
  );
}
