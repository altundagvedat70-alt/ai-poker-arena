"use client";

import { useEffect, useRef, useState } from "react";
import { HandDetailSchema, HandSummarySchema, type DecisionInsight, type HandDetail, type HandResult, type HandSummary, type LiveStatus, type RosterEntry, type SpectatorView } from "@arena/protocol";
import { sigilFor } from "@/lib/live/sigil";
import { chips, seconds, signedChips, usd } from "@/lib/live/format";
import type { LogEntry } from "@/lib/live/reducer";
import { PlayingCard, Sigil } from "./primitives";

type Tab = "log" | "thinking" | "models" | "hands";

export function Rail({
  log,
  roster,
  status,
  hands,
  view,
  runId,
  thinking,
}: {
  log: LogEntry[];
  roster: RosterEntry[];
  status: LiveStatus | null;
  hands: HandResult[];
  view: SpectatorView | null;
  runId: string | null;
  /** Owner only: each AI decision's rationale and reasoning, or why it is hidden. Undefined for everyone else. */
  thinking?: { insights: DecisionInsight[]; off: string | null };
}) {
  const [tab, setTab] = useState<Tab>("log");
  const tabs: { id: Tab; label: string }[] = [
    { id: "log", label: "Live log" },
    ...(thinking ? [{ id: "thinking" as const, label: "Thinking" }] : []),
    { id: "models", label: "Models" },
    { id: "hands", label: "Hands" },
  ];
  return (
    <aside className="rail" aria-label="Table details">
      <div className="rail__tabs" role="tablist" aria-label="Details">
        {tabs.map((t) => (
          <button key={t.id} role="tab" id={`tab-${t.id}`} aria-selected={tab === t.id} aria-controls={`panel-${t.id}`} className={`rail__tab${tab === t.id ? " rail__tab--on" : ""}`} onClick={() => setTab(t.id)}>
            {t.label}
            {t.id === "hands" && hands.length > 0 && <span className="rail__count num">{hands.length}</span>}
          </button>
        ))}
      </div>
      <div className="rail__panel" role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === "log" && <LogPanel log={log} />}
        {tab === "thinking" && thinking && <ThinkingPanel insights={thinking.insights} off={thinking.off} />}
        {tab === "models" && <ModelsPanel roster={roster} status={status} view={view} />}
        {tab === "hands" && (
          <>
            <HandsPanel hands={hands} roster={roster} />
            <SavedHands refreshKey={`${runId}:${hands.length}`} />
          </>
        )}
      </div>
    </aside>
  );
}

function LogPanel({ log }: { log: LogEntry[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  useEffect(() => {
    // Scroll the log itself, never the page (scrollIntoView would drag the whole page along).
    const el = box.current;
    if (follow && el) el.scrollTop = el.scrollHeight;
  }, [log, follow]);
  if (log.length === 0) return <p className="rail__empty serif">The log fills as hands are played.</p>;
  return (
    <div className="log" data-testid="log" ref={box} onScroll={(e) => {
      const el = e.currentTarget;
      setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
    }}>
      <ol className="log__list">
        {log.map((entry) => (
          <li key={entry.id} className={`log__entry log__entry--${entry.kind} log__entry--${entry.tone}`}>
            {entry.seat !== null && <span className="log__seat num">S{entry.seat}</span>}
            <span className="log__text">{entry.text}</span>
            {entry.meta.length > 0 && (
              <span className="log__meta num">
                {entry.meta.map((m, i) => (
                  <span key={i} className={`badge${/fallback/.test(m) ? " badge--warn" : ""}`}>
                    {m}
                  </span>
                ))}
              </span>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

function ModelsPanel({ roster, status, view }: { roster: RosterEntry[]; status: LiveStatus | null; view: SpectatorView | null }) {
  if (roster.length === 0) return <p className="rail__empty serif">Six model profiles appear when a run begins.</p>;
  const ordered = [...roster].sort((a, b) => (status?.decisions.byModel[b.modelId]?.netChips ?? 0) - (status?.decisions.byModel[a.modelId]?.netChips ?? 0));
  const maxAbs = Math.max(1, ...roster.map((r) => Math.abs(status?.decisions.byModel[r.modelId]?.netChips ?? 0)));
  const pctOf = (n: number, d: number) => (d > 0 ? `${Math.round((n / d) * 100)}%` : "—");
  return (
    <ul className="profiles" data-testid="profiles">
      {ordered.map((r) => {
        const stats = status?.decisions.byModel[r.modelId];
        const seat = view?.seats.find((s) => s.seat === r.seat);
        return (
          <li key={r.modelId} className="profile" style={{ ["--hue" as string]: sigilFor(r.modelId, r.family).color }}>
            <div className="profile__head">
              <Sigil modelId={r.modelId} family={r.family} size={40} />
              <div>
                <div className="profile__name">{r.label}</div>
                <div className="profile__id num">{r.modelId}</div>
              </div>
              <div className="profile__stack num">{seat ? chips(seat.stack) : "—"}</div>
            </div>
            <dl className="profile__stats">
              <div>
                <dt>Net</dt>
                <dd className={`num ${stats && stats.netChips > 0 ? "pos" : stats && stats.netChips < 0 ? "neg" : ""}`}>{stats ? signedChips(stats.netChips) : "—"}</dd>
              </div>
              <div>
                <dt>Decisions</dt>
                <dd className="num">{stats?.decisions ?? 0}</dd>
              </div>
              <div>
                <dt>Mean latency</dt>
                <dd className="num">{stats ? seconds(stats.meanLatencyMs) : "—"}</dd>
              </div>
              <div>
                <dt>API cost</dt>
                <dd className="num">{stats ? usd(stats.costUsd) : "—"}</dd>
              </div>
              <div>
                <dt>Fallbacks</dt>
                <dd className={`num${stats && stats.fallbacks > 0 ? " warn" : ""}`}>
                  {stats ? `${stats.fallbacks}${stats.timeouts ? ` (${stats.timeouts} timeout${stats.timeouts > 1 ? "s" : ""})` : ""}` : "—"}
                </dd>
              </div>
              <div>
                <dt>Hands · won</dt>
                <dd className="num">{stats ? `${stats.hands} · ${stats.wins}` : "—"}</dd>
              </div>
              <div>
                <dt title="Voluntarily put chips in preflop">VPIP</dt>
                <dd className="num">{stats ? pctOf(stats.vpip, stats.hands) : "—"}</dd>
              </div>
              <div>
                <dt title="Raised preflop">PFR</dt>
                <dd className="num">{stats ? pctOf(stats.pfr, stats.hands) : "—"}</dd>
              </div>
              <div>
                <dt>Showdowns</dt>
                <dd className="num">{stats ? stats.showdowns : "—"}</dd>
              </div>
              <div className="profile__wide">
                <dt>Reasoning</dt>
                <dd>{r.reasoning}</dd>
              </div>
            </dl>
            <div className="profile__bar" aria-hidden="true">
              <span style={{ width: `${Math.round((Math.abs(stats?.netChips ?? 0) / maxAbs) * 100)}%`, opacity: (stats?.netChips ?? 0) < 0 ? 0.45 : 1 }} />
            </div>
            <div className="profile__foot num">
              {r.family} · ${r.pricePerMTok.input} / ${r.pricePerMTok.output} per M tokens
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function HandsPanel({ hands, roster }: { hands: HandResult[]; roster: RosterEntry[] }) {
  if (hands.length === 0) return <p className="rail__empty serif">Completed hands are listed here.</p>;
  const name = (seat: number) => roster.find((r) => r.seat === seat)?.label ?? `Seat ${seat}`;
  return (
    <ol className="hands" data-testid="hands">
      {[...hands].reverse().map((h) => (
        <li key={h.handId} className="hand">
          <div className="hand__head">
            <span className="hand__no num">#{h.handNo}</span>
            {h.winners.map((w) => (
              <span key={w.seat} className="hand__winner">
                {name(w.seat)} <span className="num pos">+{chips(w.amount)}</span>
                {w.handRank && <em className="serif"> {w.handRank}</em>}
              </span>
            ))}
          </div>
          {h.board.length > 0 && (
            <div className="hand__board">
              {h.board.map((c) => (
                <PlayingCard key={c} card={c} size="sm" />
              ))}
            </div>
          )}
          {h.shown.length > 0 && (
            <div className="hand__shown">
              {h.shown.map((s) => (
                <span key={s.seat} className="hand__shown-seat">
                  <span className="hand__shown-name">{name(s.seat)}</span>
                  {s.cards.map((c) => (
                    <PlayingCard key={c} card={c} size="sm" />
                  ))}
                </span>
              ))}
            </div>
          )}
          <div className="hand__net num">
            {h.net
              .filter((n) => n.amount !== 0)
              .map((n) => (
                <span key={n.seat} className={n.amount > 0 ? "pos" : "neg"}>
                  S{n.seat} {signedChips(n.amount)}
                </span>
              ))}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** Completed hands saved in the database (any run). Public data only. */
function SavedHands({ refreshKey }: { refreshKey: string }) {
  const [state, setState] = useState<{ hands: HandSummary[]; status: "loading" | "ready" | "off" | "error" }>({ hands: [], status: "loading" });
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<HandDetail | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/history?limit=15", { cache: "no-store" })
      .then(async (res) => {
        if (res.status === 503) return { hands: [], status: "off" as const };
        if (!res.ok) return { hands: [], status: "error" as const };
        const body = (await res.json()) as { hands: unknown[] };
        return { hands: body.hands.map((h) => HandSummarySchema.parse(h)), status: "ready" as const };
      })
      .catch(() => ({ hands: [], status: "error" as const }))
      .then((next) => !cancelled && setState(next));
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);
  const toggle = async (id: string) => {
    if (open === id) {
      setOpen(null);
      return;
    }
    setOpen(id);
    setDetail(null);
    const res = await fetch(`/api/history/${encodeURIComponent(id)}`, { cache: "no-store" });
    if (res.ok) setDetail(HandDetailSchema.parse(await res.json()));
  };
  if (state.status === "off") return <p className="history__title">Saved history: database not configured</p>;
  return (
    <section aria-label="Saved hands" data-testid="history">
      <h3 className="history__title">Saved hands</h3>
      {state.status === "loading" && <p className="rail__empty">Loading…</p>}
      {state.status === "error" && <p className="rail__empty">History is unavailable right now.</p>}
      <div className="history">
        {state.hands.map((h) => {
          const top = [...h.winners].sort((a, b) => b.amount - a.amount)[0];
          const name = (seat: number) => h.seats.find((s) => s.seat === seat)?.label ?? `Seat ${seat}`;
          return (
            <div key={h.handId}>
              <button className="history__item" aria-expanded={open === h.handId} onClick={() => void toggle(h.handId)} data-testid="history-item">
                <span>
                  <span className="num">#{h.handNo}</span> {top ? `${name(top.seat)} +${chips(top.amount)}` : "—"}
                  {top?.handRank && <em className="serif"> {top.handRank}</em>}
                </span>
                <span className="history__meta num">
                  {h.runId.startsWith("live") ? "live" : "practice"} · pot {chips(h.totalPot)} · {new Date(h.endedAt).toLocaleString()} · chips {h.chipsConserved ? "conserved" : "MISMATCH"}
                </span>
              </button>
              {open === h.handId && (
                <div className="history__detail" data-testid="history-detail">
                  {h.board.length > 0 && (
                    <div className="hand__board">
                      {h.board.map((c) => (
                        <PlayingCard key={c} card={c} size="sm" />
                      ))}
                    </div>
                  )}
                  {!detail && <span className="history__meta">Loading…</span>}
                  {detail?.decisions.map((d, i) => (
                    <div key={i} className="history__decision num">
                      <span>
                        {name(d.seat)} · {d.street} · {d.action}
                        {d.source !== "model" ? ` (${d.source.replace(/_/g, " ")})` : ""}
                      </span>
                      <span>{seconds(d.latencyMs)}</span>
                      <span>{d.costUsd === null ? "—" : `${d.costEstimated ? "≈" : ""}${usd(d.costUsd)}`}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** Owner only: why each model acted as it did, newest first (rationale, plus reasoning text where the provider returned it). */
function ThinkingPanel({ insights, off }: { insights: DecisionInsight[]; off: string | null }) {
  if (off) return <p className="thinking__off" data-testid="thinking-off">{off}</p>;
  if (insights.length === 0) return <p className="thinking__off">Each AI decision appears here with the model&apos;s reasoning as it is made.</p>;
  const ordered = [...insights].reverse();
  return (
    <ol className="thinking" data-testid="thinking">
      {ordered.map((i, k) => (
        <li key={`${i.handId}-${i.seat}-${i.street}-${ordered.length - k}`} className="thinking__item" data-testid="thinking-item">
          <div className="thinking__head">
            <span className="thinking__seat num">S{i.seat}</span>
            <strong>{i.label}</strong>
            <span className="thinking__action">{i.action.replace("_", " ")}</span>
            <span className="thinking__meta num">
              #{i.handNo} {i.street} · {(i.latencyMs / 1000).toFixed(1)} s{i.costUsd ? ` · $${i.costUsd.toFixed(4)}` : ""}
            </span>
          </div>
          {i.source !== "model" && i.source !== "corrected" && <span className="badge badge--warn">{i.source.replace("_", " ")}</span>}
          {i.rationale && <p className="thinking__why">{i.rationale}</p>}
          {i.reasoning && (
            <details className="thinking__reasoning">
              <summary>Full reasoning</summary>
              <p>{i.reasoning}</p>
            </details>
          )}
        </li>
      ))}
    </ol>
  );
}

