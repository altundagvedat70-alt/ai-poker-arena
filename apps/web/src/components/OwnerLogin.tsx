"use client";

import { useEffect, useState, type KeyboardEvent } from "react";
import { Starfield } from "./Starfield";

function lockoutText(seconds: number): string {
  if (seconds <= 60) return `Too many attempts. Try again in ${seconds} s.`;
  return `Too many attempts. Try again in ${Math.ceil(seconds / 60)} min.`;
}

/** The owner's sign-in (deployment). Nothing else on this site is reachable without it. */
export function OwnerLogin() {
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  // While locked out: the time sign-in opens again (the server enforces it; this only explains it).
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (lockedUntil === null) return;
    const tick = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= lockedUntil) {
        setLockedUntil(null);
        setError(null);
      }
    }, 1000);
    return () => clearInterval(tick);
  }, [lockedUntil]);

  const locked = lockedUntil !== null && now < lockedUntil;
  const remaining = locked ? Math.max(1, Math.ceil((lockedUntil - now) / 1000)) : 0;

  const submit = async () => {
    setBusy(true);
    setError(null);
    const res = await fetch("/api/auth/owner", {
      method: "POST",
      headers: { "content-type": "application/json", "x-arena-operator": "1" },
      body: JSON.stringify({ passphrase }),
      cache: "no-store",
    });
    setBusy(false);
    if (res.ok) {
      window.location.replace("/");
      return;
    }
    const body = (await res.json().catch(() => ({}))) as { error?: string; attemptsLeft?: number; retryAfterSeconds?: number };
    setPassphrase("");
    if (res.status === 429) {
      const seconds = Math.max(1, Number(body.retryAfterSeconds ?? res.headers.get("retry-after") ?? 60));
      setNow(Date.now());
      setLockedUntil(Date.now() + seconds * 1000);
      setError("locked");
      return;
    }
    if (res.status === 401 && typeof body.attemptsLeft === "number") {
      setError(
        body.attemptsLeft > 0
          ? `Wrong passphrase. ${body.attemptsLeft} ${body.attemptsLeft === 1 ? "attempt" : "attempts"} left before a 15-minute pause.`
          : "Wrong passphrase. Sign-in is paused for 15 minutes.",
      );
      if (body.attemptsLeft === 0) setLockedUntil(Date.now() + 15 * 60_000);
      return;
    }
    setError(body.error ?? "Sign-in failed");
  };

  const keys = (e: KeyboardEvent<HTMLInputElement>) => setCapsLock(e.getModifierState?.("CapsLock") ?? false);

  return (
    <div className="arena login">
      <Starfield />
      <form className="login__card" onSubmit={(e) => (e.preventDefault(), void submit())}>
        <svg viewBox="0 0 40 40" className="brand__mark" aria-hidden="true">
          <circle cx="20" cy="20" r="17" />
          <ellipse cx="20" cy="20" rx="17" ry="7" transform="rotate(-28 20 20)" />
          <circle cx="20" cy="20" r="3" className="brand__core" />
        </svg>
        <h1 className="brand__title">AI Poker Arena</h1>
        <p className="login__sub">Private arena. Owner sign-in required.</p>
        <label className="field">
          <span>Passphrase</span>
          <span className="login__input">
            <input
              type={reveal ? "text" : "password"}
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              onKeyDown={keys}
              onKeyUp={keys}
              onBlur={() => setCapsLock(false)}
              autoComplete="current-password"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
              data-testid="owner-passphrase"
            />
            <button
              type="button"
              className="login__reveal"
              onClick={() => setReveal((r) => !r)}
              aria-pressed={reveal}
              aria-label={reveal ? "Hide passphrase" : "Show passphrase"}
              data-testid="owner-reveal"
            >
              {reveal ? "Hide" : "Show"}
            </button>
          </span>
        </label>
        {capsLock && (
          <p className="login__hint" data-testid="owner-capslock">
            Caps Lock is on.
          </p>
        )}
        {error && (
          <p className="dialog__error" role="alert" data-testid="owner-error">
            {error === "locked" ? lockoutText(remaining) : error}
          </p>
        )}
        <button className="btn btn--primary login__submit" type="submit" disabled={busy || locked || passphrase.length === 0} data-testid="owner-submit">
          Sign in
        </button>
      </form>
    </div>
  );
}
