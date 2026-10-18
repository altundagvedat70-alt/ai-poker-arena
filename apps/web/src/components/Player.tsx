"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ClientMessage, RosterEntry, ServerMessage, SpectatorView } from "@arena/protocol";
import { chips } from "@/lib/live/format";
import { Sigil } from "./primitives";

/*
 * Human play (M4). Everything private here comes from the player's own
 * "you" message (their seat projection); nothing is derived from spectator
 * data. Commands go over the authenticated socket; the server validates
 * every one of them (seat ownership, turn id, legal amounts).
 */

export type You = Extract<ServerMessage, { type: "you" }>;
type Send = (command: ClientMessage) => boolean;

async function post(path: string, body?: unknown): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-arena-operator": "1" },
    body: JSON.stringify(body ?? {}),
    cache: "no-store",
  });
  let json: Record<string, unknown> = {};
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    // ignore
  }
  return { ok: res.ok, body: json };
}

export const playerApi = {
  me: async (): Promise<{ signedIn: boolean; displayName?: string }> => (await fetch("/api/auth/me", { cache: "no-store" })).json(),
  signIn: (displayName: string) => post("/api/auth/guest", { displayName }),
  signOut: () => post("/api/auth/logout"),
  ticket: async (): Promise<string | null> => {
    const r = await post("/api/ws-ticket");
    return r.ok ? String(r.body.ticket) : null;
  },
};

/* ── Sign in (local guest identity) ────────────────────────────────────── */

export function SignInDialog({ onClose, onSignedIn }: { onClose: () => void; onSignedIn: (name: string) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  }, []);
  const submit = async () => {
    setBusy(true);
    setError(null);
    const r = await playerApi.signIn(name);
    setBusy(false);
    if (r.ok) onSignedIn(String(r.body.displayName));
    else setError(String(r.body.error ?? "Could not sign in"));
  };
  return (
    <dialog ref={ref} className="dialog" onClose={onClose} aria-labelledby="signin-title" data-testid="signin-dialog">
      <form className="dialog__inner" onSubmit={(e) => (e.preventDefault(), void submit())}>
        <h2 id="signin-title" className="serif dialog__title">
          Sign in to play
        </h2>
        <p className="dialog__fine">A guest session for this browser (12 hours). Play chips only: no payments, no real money.</p>
        <label className="field">
          <span>Display name (shown at the table)</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={24} autoFocus autoComplete="nickname" data-testid="signin-name" />
        </label>
        {error && (
          <p className="dialog__error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog__actions">
          <button type="button" className="btn btn--ghost" onClick={() => ref.current?.close()}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy || name.trim().length < 2} data-testid="signin-submit">
            Sign in
          </button>
        </div>
      </form>
    </dialog>
  );
}

/* ── Take a Seat ───────────────────────────────────────────────────────── */

export function SeatDialog({ view, roster, send, onClose }: { view: SpectatorView | null; roster: RosterEntry[]; send: Send; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [seat, setSeat] = useState<number | null>(null);
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  }, []);
  const seats = (view?.seats ?? []).filter((s) => s.occupant?.kind === "ai");
  return (
    <dialog ref={ref} className="dialog" onClose={onClose} aria-labelledby="seat-title" data-testid="seat-dialog">
      <form className="dialog__inner" onSubmit={(e) => e.preventDefault()}>
        <h2 id="seat-title" className="serif dialog__title">
          Take a seat
        </h2>
        <p className="dialog__fine">
          You replace the chosen model at the next hand boundary, never mid-hand. You buy in for {chips(10_000)} play chips; the model's chips are cashed out, and it returns to the seat when you leave.
        </p>
        <div className="seat-pick" role="radiogroup" aria-label="Seat">
          {seats.map((s) => {
            const r = roster.find((x) => x.seat === s.seat);
            return (
              <button
                type="button"
                role="radio"
                aria-checked={seat === s.seat}
                key={s.seat}
                className={`seat-pick__item${seat === s.seat ? " seat-pick__item--on" : ""}`}
                onClick={() => setSeat(s.seat)}
                data-testid={`pick-seat-${s.seat}`}
              >
                {r && <Sigil modelId={r.modelId} family={r.family} size={32} />}
                <span>
                  <span className="seat-pick__label">Seat {s.seat + 1}</span>
                  <span className="seat-pick__model">{s.occupant?.kind === "ai" ? s.occupant.label : ""}</span>
                </span>
              </button>
            );
          })}
        </div>
        <div className="dialog__actions">
          <button type="button" className="btn btn--ghost" onClick={() => ref.current?.close()}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={seat === null}
            onClick={() => {
              if (seat !== null) send({ type: "take_seat", seat });
              ref.current?.close();
            }}
            data-testid="seat-confirm"
          >
            Take seat {seat !== null ? seat + 1 : ""} at the next hand
          </button>
        </div>
      </form>
    </dialog>
  );
}

/* ── Seat controls: joining, leaving, sitting out ──────────────────────── */

export function PlayerPanel({ you, send, connected }: { you: You; send: Send; connected: boolean }) {
  const [confirmLeave, setConfirmLeave] = useState(false);
  if (you.seat === null && you.pendingSeat === null) return null;
  const status =
    you.pendingSeat !== null
      ? `Joining seat ${you.pendingSeat + 1} at the next hand`
      : you.leaving === "now"
        ? "Leaving: checking or folding until this hand settles"
        : you.leaving === "after_hand"
          ? "Leaving after this hand"
          : you.seatPhase === "sitting_out"
            ? "Sitting out"
            : you.sitOutNext
              ? "Sitting out from the next hand"
              : you.seatPhase === "reserved"
                ? "Seat reserved for the next hand"
                : `Playing seat ${you.seat! + 1}`;
  return (
    <section className="player-panel" aria-label="Your seat" data-testid="player-panel">
      <div className="player-panel__who">
        <span className="player-panel__name">{you.displayName}</span>
        <span className="player-panel__status" data-testid="player-status">
          {status}
        </span>
        <span className={`conn conn--${connected ? "live" : "reconnecting"}`} data-testid="player-link">
          <span className="conn__dot" aria-hidden="true" />
          {connected ? "Seat link connected" : "Reconnecting… your turn clock keeps running"}
        </span>
      </div>
      <div className="player-panel__actions">
        {you.pendingSeat !== null ? (
          <button className="btn" onClick={() => send({ type: "cancel_seat" })} data-testid="cancel-seat">
            Cancel
          </button>
        ) : (
          <>
            {you.seatPhase === "sitting_out" ? (
              <button className="btn btn--primary" onClick={() => send({ type: "sit_in" })} data-testid="sit-in">
                I&apos;m back
              </button>
            ) : (
              <button className="btn" onClick={() => send({ type: "sit_out", next: !you.sitOutNext })} aria-pressed={you.sitOutNext} disabled={you.leaving !== null} data-testid="sit-out">
                {you.sitOutNext ? "Keep playing" : "Sit out next hand"}
              </button>
            )}
            <button className="btn" onClick={() => send({ type: "leave", mode: "after_hand" })} disabled={you.leaving !== null} data-testid="leave-after">
              Leave after this hand
            </button>
            {confirmLeave ? (
              <span className="player-panel__confirm" role="alert">
                Leave now? You check or fold until this hand settles.
                <button
                  className="btn btn--danger"
                  onClick={() => {
                    send({ type: "leave", mode: "now" });
                    setConfirmLeave(false);
                  }}
                  data-testid="leave-confirm"
                >
                  Leave now
                </button>
                <button className="btn btn--ghost" onClick={() => setConfirmLeave(false)}>
                  Stay
                </button>
              </span>
            ) : (
              <button className="btn btn--danger" onClick={() => setConfirmLeave(true)} disabled={you.leaving === "now"} data-testid="leave-now">
                Leave table
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}

/* ── Betting controls ─────────────────────────────────────────────────── */

export function ActionBar({ you, send, pending, onSent }: { you: You; send: Send; pending: boolean; onSent: () => void }) {
  const view = you.view!;
  const legal = view.you.legal!;
  const turn = you.turn!;
  const me = view.seats.find((s) => s.seat === view.you.seat)!;
  const range = legal.raise ?? legal.bet;
  const kind: "raise" | "bet" = legal.raise ? "raise" : "bet";
  const pot = view.pots.reduce((a, p) => a + p.amount, 0) + view.seats.reduce((a, s) => a + s.streetBet, 0);
  const [amount, setAmount] = useState<number>(range?.min ?? 0);
  // Phones: the sizing controls open as a sheet only when wanted, so the bar never hides your seat.
  const [sizing, setSizing] = useState(false);
  useEffect(() => setAmount(range?.min ?? 0), [turn.turnId, range?.min]);

  // Sizes are street totals ("raise to"), clamped to the legal range.
  const clamp = (n: number) => (range ? Math.min(range.max, Math.max(range.min, Math.round(n))) : 0);
  const presets = useMemo(() => {
    if (!range) return [];
    const maxBet = me.streetBet + legal.toCall;
    const potAfterCall = pot + legal.toCall;
    const to = (f: number) => clamp(maxBet + f * potAfterCall);
    return [
      { label: "½ pot", value: to(0.5) },
      { label: "¾ pot", value: to(0.75) },
      { label: "Pot", value: to(1) },
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turn.turnId, pot, legal.toCall, me.streetBet, range?.min, range?.max]);

  const act = (intent: Parameters<Send>[0] & { type: "act" }) => {
    if (send(intent)) onSent();
  };
  const actionId = () => `${turn.turnId.slice(-12)}-${Math.random().toString(36).slice(2, 10)}`;
  const doFold = () => act({ type: "act", turnId: turn.turnId, actionId: actionId(), intent: { kind: "fold" } });
  const doCheckCall = () => act({ type: "act", turnId: turn.turnId, actionId: actionId(), intent: legal.canCheck ? { kind: "check" } : { kind: "call" } });
  const doBet = () => range && act({ type: "act", turnId: turn.turnId, actionId: actionId(), intent: amount >= range.max ? { kind: "all_in" } : { kind, amount: clamp(amount) } });
  const doAllIn = () => act({ type: "act", turnId: turn.turnId, actionId: actionId(), intent: { kind: "all_in" } });

  // Keyboard: F fold, C check/call, R focus the amount, Enter bet/raise.
  const amountRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (pending || e.target instanceof HTMLInputElement || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "f" && legal.canFold && !legal.canCheck) doFold();
      else if (e.key === "c") doCheckCall();
      else if (e.key === "r" && range) amountRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <section className="action-bar" aria-label="Your turn" data-testid="action-bar">
      <Countdown deadlineAt={turn.deadlineAt} serverNow={turn.serverNow} turnId={turn.turnId} />
      <div className="action-bar__main">
        <div className="action-bar__buttons">
          {legal.canFold && !legal.canCheck && (
            <button className="btn btn--fold" onClick={doFold} disabled={pending} data-testid="act-fold" aria-keyshortcuts="F">
              Fold
            </button>
          )}
          {(legal.canCheck || legal.call) && (
            <button className="btn btn--call" onClick={doCheckCall} disabled={pending} data-testid="act-checkcall" aria-keyshortcuts="C">
              {legal.canCheck ? "Check" : `Call ${chips(legal.call!.amount)}${legal.call!.allIn ? " (all-in)" : ""}`}
            </button>
          )}
          {range && (
            <button className="btn btn--primary desk-only" onClick={doBet} disabled={pending} data-testid="act-bet">
              {amount >= range.max ? `All-in ${chips(range.max)}` : `${kind === "raise" ? "Raise to" : "Bet"} ${chips(clamp(amount))}`}
            </button>
          )}
          {range && amount < range.max && (
            <button className="btn btn--allin desk-only" onClick={doAllIn} disabled={pending} data-testid="act-allin">
              All-in {chips(range.max)}
            </button>
          )}
          {range && (
            <button className={`btn mobile-only${sizing ? " btn--toggle-on" : ""}`} onClick={() => setSizing((v) => !v)} aria-expanded={sizing} disabled={pending} data-testid="act-size">
              {kind === "raise" ? "Raise" : "Bet"} {sizing ? "▴" : "▾"}
            </button>
          )}
        </div>
        {range && (
          <div className={`action-bar__sizing${sizing ? " action-bar__sizing--open" : ""}`}>
            <input
              type="range"
              min={range.min}
              max={range.max}
              step={Math.max(1, Math.round(view.bigBlind / 2))}
              value={clamp(amount)}
              onChange={(e) => setAmount(Number(e.target.value))}
              aria-label={`${kind === "raise" ? "Raise to" : "Bet"} amount`}
              data-testid="act-slider"
            />
            <input
              ref={amountRef}
              className="num"
              type="number"
              min={range.min}
              max={range.max}
              value={amount}
              onChange={(e) => setAmount(Number(e.target.value))}
              onKeyDown={(e) => {
                if (e.key === "Enter") doBet();
              }}
              aria-label="Exact amount"
              data-testid="act-amount"
            />
            {presets.map((p) => (
              <button key={p.label} className="btn btn--chip" onClick={() => setAmount(p.value)} disabled={pending}>
                {p.label}
              </button>
            ))}
            <span className="action-bar__hint num">
              min {chips(range.min)} · max {chips(range.max)}
            </span>
            <span className="action-bar__sheet-actions mobile-only">
              <button className="btn btn--primary" onClick={doBet} disabled={pending} data-testid="act-bet-mobile">
                {amount >= range.max ? `All-in ${chips(range.max)}` : `${kind === "raise" ? "Raise to" : "Bet"} ${chips(clamp(amount))}`}
              </button>
              {amount < range.max && (
                <button className="btn btn--allin" onClick={doAllIn} disabled={pending}>
                  All-in {chips(range.max)}
                </button>
              )}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}

function Countdown({ deadlineAt, serverNow, turnId }: { deadlineAt: number; serverNow: number; turnId: string }) {
  // Correct for clock skew: the server sent its own "now" with the deadline.
  const [offset] = useState(() => serverNow - Date.now());
  const total = useRef(Math.max(1, deadlineAt - serverNow));
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    total.current = Math.max(1, deadlineAt - serverNow);
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, [turnId, deadlineAt, serverNow]);
  const left = Math.max(0, deadlineAt - (now + offset));
  const frac = Math.min(1, left / total.current);
  const r = 22;
  const c = 2 * Math.PI * r;
  return (
    <div className={`countdown${left < 5_000 ? " countdown--low" : ""}`} role="timer" aria-label={`${Math.ceil(left / 1000)} seconds left`} data-testid="countdown">
      <svg viewBox="0 0 52 52" aria-hidden="true">
        <circle cx="26" cy="26" r={r} className="countdown__track" />
        <circle cx="26" cy="26" r={r} className="countdown__fill" strokeDasharray={c} strokeDashoffset={c * (1 - frac)} transform="rotate(-90 26 26)" />
      </svg>
      <span className="countdown__num num">{Math.ceil(left / 1000)}</span>
    </div>
  );
}
