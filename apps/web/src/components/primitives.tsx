"use client";

import { memo, useMemo } from "react";
import { cardName, chips, rankGlyph } from "@/lib/live/format";
import { polygonPoints, sigilFor } from "@/lib/live/sigil";

/* ── Model sigil ─────────────────────────────────────────────────────────── */

export const Sigil = memo(function Sigil({ modelId, family, size = 48, thinking = false }: { modelId: string; family: string; size?: number; thinking?: boolean }) {
  const spec = useMemo(() => sigilFor(modelId, family), [modelId, family]);
  return (
    <svg className={`sigil${thinking ? " sigil--thinking" : ""}`} width={size} height={size} viewBox="0 0 100 100" aria-hidden="true" style={{ ["--hue" as string]: spec.color }}>
      <g className="sigil__rings">
        {spec.rings.map((r, i) => (
          <circle key={i} cx="50" cy="50" r={r.r} fill="none" stroke={i === 0 ? spec.color : spec.dim} strokeWidth={r.width} strokeDasharray={r.dash ?? undefined} />
        ))}
      </g>
      <g className="sigil__ticks" stroke={spec.color} strokeWidth="1.1" strokeLinecap="round">
        {spec.ticks.map((t, i) => {
          const a = (t.angle * Math.PI) / 180;
          return <line key={i} x1={50 + t.inner * Math.cos(a)} y1={50 + t.inner * Math.sin(a)} x2={50 + t.outer * Math.cos(a)} y2={50 + t.outer * Math.sin(a)} opacity={t.inner < 23 ? 0.95 : 0.5} />;
        })}
      </g>
      <polygon points={polygonPoints(spec.mark.sides, spec.mark.radius, spec.mark.rotation)} fill="none" stroke={spec.color} strokeWidth="1.4" />
      <polygon points={polygonPoints(spec.mark.sides, spec.mark.radius * spec.mark.inset, spec.mark.rotation + 180 / spec.mark.sides)} fill={spec.color} opacity="0.85" />
    </svg>
  );
});

/** The thin arc that fills against the decision timeout. */
export function TimeoutArc({ progress, size = 64 }: { progress: number; size?: number }) {
  const r = 46;
  const c = 2 * Math.PI * r;
  return (
    <svg className="timeout-arc" width={size} height={size} viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r={r} fill="none" className="timeout-arc__track" />
      <circle cx="50" cy="50" r={r} fill="none" className="timeout-arc__fill" strokeDasharray={c} strokeDashoffset={c * (1 - Math.min(1, Math.max(0, progress)))} transform="rotate(-90 50 50)" />
    </svg>
  );
}

/* ── Cards ───────────────────────────────────────────────────────────────── */

/** Original geometric pips, drawn in a 20×20 box. */
const PIPS: Record<string, string> = {
  h: "M10 17.5 L3.2 10.4 A3.9 3.9 0 0 1 10 5.2 A3.9 3.9 0 0 1 16.8 10.4 Z",
  d: "M10 2.5 L16.5 10 L10 17.5 L3.5 10 Z",
  s: "M10 2.5 L16.8 9.6 A3.9 3.9 0 0 1 11 14.2 L12.6 17.5 L7.4 17.5 L9 14.2 A3.9 3.9 0 0 1 3.2 9.6 Z",
  c: "M10 3 A3.3 3.3 0 0 1 12.9 8 A3.3 3.3 0 1 1 11 13.4 L12.6 17.5 L7.4 17.5 L9 13.4 A3.3 3.3 0 1 1 7.1 8 A3.3 3.3 0 0 1 10 3 Z",
};

export function Pip({ suit, className }: { suit: string; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 20 20" aria-hidden="true">
      <path d={PIPS[suit] ?? PIPS.s} />
    </svg>
  );
}

export const PlayingCard = memo(function PlayingCard({ card, size = "md", highlight = false, dim = false }: { card: string; size?: "sm" | "md" | "lg"; highlight?: boolean; dim?: boolean }) {
  const suit = card[1] ?? "s";
  const red = suit === "h" || suit === "d";
  return (
    <div className={`card card--${size} card--face${red ? " card--red" : ""}${highlight ? " card--win" : ""}${dim ? " card--dim" : ""}`} role="img" aria-label={cardName(card)} data-card={card}>
      <span className="card__index">
        <span className="card__rank">{rankGlyph(card)}</span>
        <Pip suit={suit} className="card__suit-small" />
      </span>
      <Pip suit={suit} className="card__pip" />
    </div>
  );
});

export function CardBack({ size = "sm" }: { size?: "sm" | "md" | "lg" }) {
  return (
    <div className={`card card--${size} card--back`} role="img" aria-label="Face-down card">
      <svg viewBox="0 0 40 56" aria-hidden="true" className="card__etch">
        <ellipse cx="20" cy="28" rx="13" ry="13" />
        <ellipse cx="20" cy="28" rx="8" ry="16" transform="rotate(35 20 28)" />
        <circle cx="20" cy="28" r="1.6" />
      </svg>
    </div>
  );
}

export function CardSlot({ size = "md" }: { size?: "sm" | "md" | "lg" }) {
  return <div className={`card card--${size} card--slot`} aria-hidden="true" />;
}

/* ── Chips ───────────────────────────────────────────────────────────────── */

/** Five denominations, told apart by edge pattern and tone (works without color). */
const DENOMS = [
  { value: 5_000, tone: "#C9B98F", notches: 12 },
  { value: 1_000, tone: "#9AA3AD", notches: 8 },
  { value: 500, tone: "#B98B6E", notches: 6 },
  { value: 100, tone: "#E9E4D8", notches: 4 },
  { value: 25, tone: "#6E7781", notches: 3 },
];

export function ChipDisc({ tone, notches, size = 18 }: { tone: string; notches: number; size?: number }) {
  return (
    <svg className="chip" width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r="9" fill="#14171b" stroke={tone} strokeWidth="1.4" />
      <circle cx="10" cy="10" r="9" fill="none" stroke={tone} strokeWidth="2.6" strokeDasharray={`${(56.5 / notches) * 0.35} ${(56.5 / notches) * 0.65}`} opacity="0.9" />
      <circle cx="10" cy="10" r="5.2" fill="none" stroke={tone} strokeWidth="0.7" opacity="0.7" />
    </svg>
  );
}

/** Decompose an amount into at most `max` discs, largest first. */
export function chipBreakdown(amount: number, max = 5) {
  const discs: (typeof DENOMS)[number][] = [];
  let left = amount;
  for (const d of DENOMS) {
    while (left >= d.value && discs.length < max) {
      discs.push(d);
      left -= d.value;
    }
  }
  if (discs.length === 0 && amount > 0) discs.push(DENOMS.at(-1)!);
  return discs;
}

export function ChipStack({ amount, label = true }: { amount: number; label?: boolean }) {
  const discs = chipBreakdown(amount);
  return (
    <span className="chip-stack">
      <span className="chip-stack__discs" aria-hidden="true">
        {discs.map((d, i) => (
          <span key={i} className="chip-stack__disc" style={{ transform: `translateY(${-i * 3}px)` }}>
            <ChipDisc tone={d.tone} notches={d.notches} />
          </span>
        ))}
      </span>
      {label && <span className="chip-stack__amount num">{chips(amount)}</span>}
    </span>
  );
}

/* ── Street arc: four ticks, pre → river ─────────────────────────────────── */

const STREETS = ["preflop", "flop", "turn", "river"] as const;

export function StreetArc({ street }: { street: string | null }) {
  const at = street === "showdown" ? 4 : STREETS.indexOf((street ?? "") as (typeof STREETS)[number]);
  return (
    <div className="street-arc" role="img" aria-label={street ? `Street: ${street}` : "Between hands"}>
      <svg viewBox="0 0 120 34" aria-hidden="true">
        <path d="M8 30 A60 60 0 0 1 112 30" className="street-arc__path" />
        {STREETS.map((s, i) => {
          const a = Math.PI - (Math.PI * (i + 0.5)) / 4;
          const x = 60 + 52 * Math.cos(a) * 1.0;
          const y = 30 - 26 * Math.sin(a);
          return <circle key={s} cx={x} cy={y} r={i <= at ? 3.2 : 2.2} className={i <= at ? "street-arc__tick street-arc__tick--on" : "street-arc__tick"} />;
        })}
      </svg>
      <span className="street-arc__label">{street ? (street === "preflop" ? "pre-flop" : street) : "—"}</span>
    </div>
  );
}
