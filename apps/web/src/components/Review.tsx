"use client";

import { useEffect, useState } from "react";
import { ReviewRunSchema, ReviewRunSummarySchema, type ReviewAction, type ReviewHand, type ReviewRun, type ReviewRunSummary } from "@arena/protocol";
import { chips, signedChips, usd } from "@/lib/live/format";
import { PlayingCard } from "./primitives";
import { Starfield } from "./Starfield";

/*
 * Owner review of finished games: every seat's hole cards, every action with the
 * model's stated rationale and full reasoning (where the provider returned it),
 * and per-player statistics. The arena refuses the game in progress.
 */

async function get(path: string): Promise<{ ok: boolean; body: unknown }> {
  const res = await fetch(path, { headers: { "x-arena-operator": "1" }, cache: "no-store" });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // Non-JSON error page.
  }
  return { ok: res.ok, body };
}

function when(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function duration(a: string, b: string): string {
  const s = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000));
  return s < 90 ? `${s} s` : `${Math.round(s / 60)} min`;
}

function Shell({ title, back, children }: { title: string; back: { href: string; label: string }[]; children: React.ReactNode }) {
  return (
    <div className="arena review">
      <Starfield />
      <header className="review__top">
        <div>
          <p className="review__crumbs">
            {back.map((b) => (
              <a key={b.href} href={b.href} className="review__back">
                ← {b.label}
              </a>
            ))}
          </p>
          <h1 className="serif review__title">{title}</h1>
        </div>
      </header>
      <main className="review__main">{children}</main>
    </div>
  );
}

export function ReviewList() {
  const [runs, setRuns] = useState<ReviewRunSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void get("/api/review?limit=50").then((r) => {
      if (!r.ok) return setError(String((r.body as { error?: string } | null)?.error ?? "Could not load the games"));
      const parsed = (r.body as { runs: unknown[] }).runs.map((x) => ReviewRunSummarySchema.parse(x));
      setRuns(parsed);
    });
  }, []);
  return (
    <Shell title="Game review" back={[{ href: "/", label: "Table" }]}>
      <p className="review__lead">Every finished game: all hole cards, each decision with the model&apos;s reasoning, and statistics. The game being played appears here when it ends.</p>
      {error && <p className="dialog__error">{error}</p>}
      {runs === null && !error && <p className="review__lead">Loading…</p>}
      {runs?.length === 0 && <p className="review__lead">No finished games yet.</p>}
      <ol className="review-runs">
        {runs?.map((r) => (
          <li key={r.runId}>
            <a href={`/review/${r.runId}`} className="review-run" data-testid={`review-run-${r.runId}`}>
              <span className={`pill pill--${r.mode === "live" ? "live" : "practice"}`}>{r.mode === "live" ? "LIVE" : "PRACTICE"}</span>
              <span className="review-run__when">{when(r.startedAt)}</span>
              <span className="review-run__stats num">
                {r.hands} {r.hands === 1 ? "hand" : "hands"} · {r.decisions} decisions{r.fallbacks ? ` · ${r.fallbacks} fallbacks` : ""} · {r.mode === "live" ? usd(r.costUsd) : "free"}
              </span>
              <span className="review-run__players">{r.players.join(", ")}</span>
            </a>
          </li>
        ))}
      </ol>
    </Shell>
  );
}

export function ReviewGame({ runId }: { runId: string }) {
  const [review, setReview] = useState<ReviewRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void get(`/api/review/${encodeURIComponent(runId)}`).then((r) => {
      if (!r.ok) return setError(String((r.body as { error?: string } | null)?.error ?? "Could not load this game"));
      setReview(ReviewRunSchema.parse(r.body));
    });
  }, [runId]);
  const run = review?.run;
  return (
    <Shell title={run ? `${run.mode === "live" ? "Live" : "Practice"} game · ${when(run.startedAt)}` : "Game review"} back={[{ href: "/", label: "Table" }, { href: "/review", label: "All games" }]}>
      {error && <p className="dialog__error">{error}</p>}
      {!review && !error && <p className="review__lead">Loading…</p>}
      {review && run && (
        <>
          <dl className="review-summary" data-testid="review-summary">
            <div>
              <dt>Hands</dt>
              <dd className="num">{run.hands}</dd>
            </div>
            <div>
              <dt>Decisions</dt>
              <dd className="num">{run.decisions}</dd>
            </div>
            <div>
              <dt>Fallbacks</dt>
              <dd className="num">{run.fallbacks}</dd>
            </div>
            <div>
              <dt>Cost</dt>
              <dd className="num">{run.mode === "live" ? usd(run.costUsd) : "free"}</dd>
            </div>
            <div>
              <dt>Duration</dt>
              <dd className="num">{duration(run.startedAt, run.endedAt)}</dd>
            </div>
          </dl>

          <section aria-labelledby="stats-title">
            <h2 id="stats-title" className="review__h2">
              Players
            </h2>
            <div className="review-table-wrap">
              <table className="review-table num" data-testid="review-stats">
                <thead>
                  <tr>
                    <th scope="col">Player</th>
                    <th scope="col">Net</th>
                    <th scope="col" title="Voluntarily put chips in preflop">
                      VPIP
                    </th>
                    <th scope="col" title="Raised preflop">
                      PFR
                    </th>
                    <th scope="col">Showdowns won</th>
                    <th scope="col" title="fold / check / call / bet / raise / all-in">
                      F / X / C / B / R / A
                    </th>
                    <th scope="col">Fallbacks</th>
                    <th scope="col">Avg think</th>
                    <th scope="col">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {review.players.map((p) => (
                    <tr key={p.key}>
                      <th scope="row">{p.label}</th>
                      <td className={p.net > 0 ? "pos" : p.net < 0 ? "neg" : ""}>{signedChips(p.net)}</td>
                      <td>{pct(p.vpip, p.hands)}</td>
                      <td>{pct(p.pfr, p.hands)}</td>
                      <td>
                        {p.showdownWins}/{p.showdowns}
                      </td>
                      <td>
                        {p.actions.fold} / {p.actions.check} / {p.actions.call} / {p.actions.bet} / {p.actions.raise} / {p.actions.all_in}
                      </td>
                      <td>{p.modelId ? `${p.fallbacks}/${p.decisions}` : "—"}</td>
                      <td>{p.avgLatencyMs !== null ? `${(p.avgLatencyMs / 1000).toFixed(1)} s` : "—"}</td>
                      <td>{p.modelId ? (run.mode === "live" ? usd(p.costUsd) : "free") : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section aria-labelledby="hands-title">
            <h2 id="hands-title" className="review__h2">
              Hands
            </h2>
            <ol className="review-hands">
              {review.hands.map((h, i) => (
                <HandReview key={h.handId} hand={h} open={i === review.hands.length - 1 || review.hands.length <= 3} live={run.mode === "live"} />
              ))}
            </ol>
          </section>
        </>
      )}
    </Shell>
  );
}

function pct(n: number, of: number): string {
  return of ? `${Math.round((n / of) * 100)}%` : "—";
}

const STREETS = ["preflop", "flop", "turn", "river"] as const;

function actionText(a: ReviewAction): string {
  const verb = { fold: "folds", check: "checks", call: "calls", bet: "bets", raise: "raises to", all_in: "goes all-in" }[a.action] ?? a.action;
  if (a.action === "bet" || a.action === "raise") return `${verb} ${chips(a.streetBet)}`;
  if (a.action === "call") return `${verb} ${chips(a.chipsAdded)}`;
  if (a.action === "all_in") return `${verb} (${chips(a.streetBet)})`;
  return verb;
}

function HandReview({ hand, open, live }: { hand: ReviewHand; open: boolean; live: boolean }) {
  const winners = hand.winners.map((w) => `${hand.seats.find((s) => s.seat === w.seat)?.label ?? `Seat ${w.seat}`} wins ${chips(w.amount)}${w.handRank ? ` (${w.handRank})` : ""}`);
  return (
    <li className="review-hand" data-testid={`review-hand-${hand.handNo}`}>
      <details open={open}>
        <summary className="review-hand__summary">
          <span className="review-hand__no num">#{hand.handNo}</span>
          <span>{winners.join(" · ") || "No winner recorded"}</span>
          <span className="review-hand__pot num">pot {chips(hand.totalPot)}</span>
        </summary>
        <div className="review-hand__body">
          <div className="review-board" aria-label="Board">
            {hand.board.length ? hand.board.map((c) => <PlayingCard key={c} card={c} size="sm" />) : <span className="review__lead">No board: the hand ended preflop.</span>}
          </div>
          <ul className="review-seats">
            {hand.seats.map((s) => (
              <li key={s.seat} className="review-seat" data-testid={`review-seat-${hand.handNo}-${s.seat}`}>
                <span className="review-seat__name">
                  <span className="num">S{s.seat}</span> {s.label}
                  {hand.buttonSeat === s.seat && <span className="badge">D</span>}
                </span>
                <span className="review-seat__cards">
                  {s.cards.map((c) => (
                    <PlayingCard key={c} card={c} size="sm" />
                  ))}
                </span>
                <span className={`review-seat__net num ${s.net > 0 ? "pos" : s.net < 0 ? "neg" : ""}`}>{signedChips(s.net)}</span>
              </li>
            ))}
          </ul>
          {STREETS.map((street) => {
            const acts = hand.actions.filter((a) => a.street === street);
            if (acts.length === 0) return null;
            return (
              <div key={street} className="review-street">
                <h3 className="review-street__name">{street}</h3>
                <ol className="review-actions">
                  {acts.map((a, k) => (
                    <li key={k} className="review-action" data-testid="review-action">
                      <p className="review-action__line">
                        <span className="num review-action__seat">S{a.seat}</span>
                        <strong>{a.label}</strong> <span className="review-action__what">{actionText(a)}</span>
                        {a.allIn && a.action !== "all_in" && <span className="badge">all-in</span>}
                        {a.source !== "model" && a.source !== "corrected" && a.source !== "human" && <span className="badge badge--warn">{a.source.replace(/_/g, " ")}</span>}
                        {a.decision && (
                          <span className="review-action__meta num">
                            {a.decision.latencyMs !== null ? `${(a.decision.latencyMs / 1000).toFixed(1)} s` : ""}
                            {live && a.decision.costUsd !== null ? ` · ${usd(a.decision.costUsd)}` : ""}
                          </span>
                        )}
                      </p>
                      {a.decision?.rationale && <p className="review-action__why">{a.decision.rationale}</p>}
                      {a.decision?.reasoning && (
                        <details className="thinking__reasoning">
                          <summary>Full reasoning</summary>
                          <p>{a.decision.reasoning}</p>
                        </details>
                      )}
                    </li>
                  ))}
                </ol>
              </div>
            );
          })}
        </div>
      </details>
    </li>
  );
}
