"use client";

import { useState } from "react";
import { Starfield } from "./Starfield";

/** The owner's sign-in (deployment). Nothing else on this site is reachable without it. */
export function OwnerLogin() {
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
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
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    setError(body.error ?? "Sign-in failed");
    setPassphrase("");
  };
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
          <input
            type="password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            autoComplete="current-password"
            autoFocus
            data-testid="owner-passphrase"
          />
        </label>
        {error && (
          <p className="dialog__error" role="alert">
            {error}
          </p>
        )}
        <button className="btn btn--primary login__submit" type="submit" disabled={busy || passphrase.length === 0} data-testid="owner-submit">
          Sign in
        </button>
      </form>
    </div>
  );
}
