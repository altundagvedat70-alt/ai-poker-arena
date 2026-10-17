"use client";

import { useEffect, useRef, useState } from "react";
import type { HandResult, LiveStatus, RosterEntry, SpectatorView } from "@arena/protocol";
import { chips, seconds, signedChips, usd } from "@/lib/live/format";
import type { LogEntry } from "@/lib/live/reducer";
import { PlayingCard, Sigil } from "./primitives";

type Tab = "log" | "models" | "hands";

export function Rail({ log, roster, status, hands, view }: { log: LogEntry[]; roster: RosterEntry[]; status: LiveStatus | null; hands: HandResult[]; view: SpectatorView | null }) {
  const [tab, setTab] = useState<Tab>("log");
  const tabs: { id: Tab; label: string }[] = [
    { id: "log", label: "Live log" },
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
        {tab === "models" && <ModelsPanel roster={roster} status={status} view={view} />}
        {tab === "hands" && <HandsPanel hands={hands} roster={roster} />}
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
  return (
    <ul className="profiles" data-testid="profiles">
      {roster.map((r) => {
        const stats = status?.decisions.byModel[r.modelId];
        const seat = view?.seats.find((s) => s.seat === r.seat);
        return (
          <li key={r.modelId} className="profile">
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
                <dt>Reasoning</dt>
                <dd>{r.reasoning}</dd>
              </div>
            </dl>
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
