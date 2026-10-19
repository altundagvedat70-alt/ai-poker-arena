"use client";

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { LIVE_CONFIRMATION_PHRASE, type DecisionInsight, type HandResult, type ModelsState, type Quote, type SpectatorView } from "@arena/protocol";
import { AnimationQueue } from "@/lib/live/animation";
import { chips, seconds, usd } from "@/lib/live/format";
import { initialState, reduce } from "@/lib/live/reducer";
import { ArenaSocket } from "@/lib/live/socket";
import { ModelsDialog } from "./Models";
import { Rail } from "./Rail";
import { Starfield } from "./Starfield";
import { ActionBar, PlayerPanel, SeatDialog, SignInDialog, playerApi, type You } from "./Player";
import { Table, type DisplayedAction, type Playing } from "./Table";

/*
 * The spectator page. State comes only from the arena's spectator socket
 * (public events and spectator views); the table displays views committed by
 * the animation queue, so every animation is a real event and every number
 * shown is one the server sent. Operator controls go through this app's own
 * server routes, which hold the operator token; nothing here can start a
 * billable run without the explicit confirmation flow below.
 */

async function control(path: string, init?: RequestInit): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  const res = await fetch(path, { ...init, headers: { "content-type": "application/json", "x-arena-operator": "1", ...(init?.headers ?? {}) }, cache: "no-store" });
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // Non-JSON error page.
  }
  return { ok: res.ok, body };
}

export function Arena({ wsUrl, accessMode = "open" }: { wsUrl: string; accessMode?: "open" | "owner" }) {
  const [state, dispatch] = useReducer(reduce, initialState);
  const [displayed, setDisplayed] = useState<SpectatorView | null>(null);
  const [playing, setPlaying] = useState<Playing | null>(null);
  const [actions, setActions] = useState<Record<number, DisplayedAction>>({});
  const actionKey = useRef(0);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone: "info" | "error" } | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const socketRef = useRef<ArenaSocket | null>(null);
  // Human player (M4): identity, private seat state, and pending commands.
  const [auth, setAuth] = useState<{ signedIn: boolean; displayName?: string } | null>(null);
  // Owner mode: the page only renders for a signed-in owner, so every connection authenticates.
  const authRef = useRef(accessMode === "owner");
  const [you, setYou] = useState<You | null>(null);
  // Owner watching: each AI decision's reasoning for this run (owner-only channel).
  const [insights, setInsights] = useState<DecisionInsight[]>([]);
  const [signInOpen, setSignInOpen] = useState(false);
  const [seatOpen, setSeatOpen] = useState(false);
  const [actionPending, setActionPending] = useState<string | null>(null);
  const queueRef = useRef<AnimationQueue | null>(null);
  const playId = useRef(0);
  const tableRef = useRef<HTMLDivElement>(null);
  const runIdRef = useRef<string | null>(null);

  // Reduced motion: the OS setting, or this page's own toggle (remembered in this browser).
  const [motionOff, setMotionOff] = useState(false);
  const motionOffRef = useRef(false);
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem("arena.motion") === "off";
      setMotionOff(saved);
    } catch {
      // Storage unavailable (private mode): default on.
    }
  }, []);
  useEffect(() => {
    motionOffRef.current = motionOff;
    document.documentElement.dataset.motion = motionOff ? "reduced" : "full";
    try {
      window.localStorage.setItem("arena.motion", motionOff ? "off" : "on");
    } catch {
      // ignore
    }
  }, [motionOff]);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(mq.matches || motionOff);
    const on = () => setReducedMotion(mq.matches || motionOffRef.current);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [motionOff]);

  useEffect(() => {
    const queue = new AnimationQueue({
      onPlay: (cue, durationMs) => setPlaying({ cue, durationMs, id: ++playId.current }),
      onCommit: (view, cue) => {
        if (view) setDisplayed(view);
        setPlaying(null);
        // Action badges follow the animation: they appear when the cue lands.
        const e = cue?.event;
        if (e?.type === "HandStarted") setActions({});
        else if (e?.type === "StreetDealt") setActions((a) => Object.fromEntries(Object.entries(a).filter(([, x]) => x.action === "fold" || x.allIn)));
        else if (e?.type === "ActionTaken") {
          const handId = view?.handId ?? cue?.before?.handId ?? null;
          setActions((a) => ({ ...a, [e.seat]: { handId, action: e.action, chipsAdded: e.chipsAdded, streetBet: e.streetBet, allIn: e.allIn, source: e.source, key: ++actionKey.current } }));
        }
      },
      hidden: () => document.hidden,
      reducedMotion: () => motionOffRef.current || window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    });
    queueRef.current = queue;
    const socket = new ArenaSocket(wsUrl, {
      onConnection: (connection) => dispatch({ type: "connection", connection }),
      // Signed in: authenticate each connection with a fresh single-use ticket.
      ticket: () => (authRef.current ? playerApi.ticket() : Promise.resolve(null)),
      onMessage: (message) => {
        if (message.type === "you") {
          setYou(message);
          setActionPending((p) => (p && message.turn?.turnId === p ? p : null));
          return;
        }
        if (message.type === "insight") {
          setInsights((prev) => {
            const run = message.insights[0]?.runId;
            const base = run && prev[0] && prev[0].runId !== run ? [] : prev;
            const key = (i: DecisionInsight) => `${i.runId}|${i.handId}|${i.seat}|${i.street}|${i.action}|${i.latencyMs}`;
            const seen = new Set(base.map(key));
            return [...base, ...message.insights.filter((i) => !seen.has(key(i)))];
          });
          return;
        }
        if (message.type === "command_result") {
          if (message.command === "act") setActionPending(null);
          if (!message.ok && message.error && message.command !== "auth") setNotice({ text: message.error, tone: "error" });
          return;
        }
        if (message.type === "session_ended") {
          authRef.current = false;
          setAuth({ signedIn: false });
          setYou(null);
          setNotice({ text: `Signed out: ${message.reason}.`, tone: "info" });
          return;
        }
        dispatch({ type: "message", message, now: Date.now() });
        if (message.type === "snapshot") {
          runIdRef.current = message.run?.runId ?? null;
          queue.reset(message.view);
          setActions({});
        } else if (message.type === "run" && message.run.runId !== runIdRef.current) {
          runIdRef.current = message.run.runId;
          queue.reset(null);
        } else if (message.type === "event") {
          queue.push(message.event, message.view, message.seq);
        }
      },
    });
    socketRef.current = socket;
    socket.start();
    // Diagnostics for tests and operators (counters only; no game data).
    (window as unknown as { __arena?: unknown }).__arena = {
      get queue() {
        return { ...queue.stats, backlog: queue.backlog, displayedVersion: queue.displayed?.stateVersion ?? null };
      },
      get socket() {
        return { ...socket.stats };
      },
    };
    const onVisible = () => {
      if (document.hidden) queue.fastForward();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      socket.stop();
      queue.dispose();
    };
  }, [wsUrl]);

  useEffect(() => {
    playerApi
      .me()
      .then((me) => {
        authRef.current = me.signedIn;
        setAuth(me);
        if (me.signedIn) socketRef.current?.reconnect();
      })
      .catch(() => setAuth({ signedIn: false }));
  }, []);

  const send = useCallback((command: Parameters<ArenaSocket["send"]>[0]) => socketRef.current?.send(command) ?? false, []);
  const signOut = useCallback(async () => {
    await playerApi.signOut();
    if (accessMode === "owner") {
      window.location.replace("/login");
      return;
    }
    authRef.current = false;
    setAuth({ signedIn: false });
    setYou(null);
    socketRef.current?.reconnect();
  }, [accessMode]);

  const run = state.run;
  const roster = run?.roster ?? [];
  const phase = run?.phase ?? null;
  const active = run !== null && phase !== "finished";
  // The result of the hand the table is *displaying* (the reducer may already hold later hands).
  const lastResult: HandResult | null = displayed ? (state.hands.find((h) => h.handId === displayed.handId) ?? null) : null;
  const status = state.status;
  const announce = state.log.at(-1)?.text ?? "";

  const act = useCallback(async (action: "pause" | "resume" | "stop") => {
    setBusy(true);
    const r = await control(`/api/control/${action}`, { method: "POST", body: "{}" });
    setBusy(false);
    setNotice(r.ok ? { text: action === "pause" ? "Pausing after the current hand." : action === "stop" ? "Stopping after the current hand." : "Resumed.", tone: "info" } : { text: String(r.body.error ?? "Request failed"), tone: "error" });
  }, []);

  const watchLive = useCallback(() => {
    socketRef.current?.reconnectNow();
    queueRef.current?.fastForward();
    tableRef.current?.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "center" });
  }, [reducedMotion]);

  const idleMessage = useMemo(() => {
    if (state.connection !== "live" && !displayed) return state.connection === "connecting" ? "Connecting to the arena…" : "The arena server is not reachable. Retrying…";
    if (!run) return "No game is running. Start an AI game, or stay: the table appears here when one begins.";
    if (!displayed || displayed.handNo === 0) return phase === "finished" ? null : "Seating six models…";
    return null;
  }, [state.connection, displayed, run, phase]);

  const totalCost = status ? status.cost.reportedUsd : 0;
  const meanLatency = useMemo(() => {
    const models = status ? Object.values(status.decisions.byModel) : [];
    const n = models.reduce((a, m) => a + m.decisions, 0);
    return n ? models.reduce((a, m) => a + m.meanLatencyMs * m.decisions, 0) / n : null;
  }, [status]);

  return (
    <div className="arena">
      <a className="skip-link" href="#table">
        Skip to the table
      </a>
      <Starfield paused={motionOff} />
      <header className="topbar">
        <div className="brand">
          <svg viewBox="0 0 40 40" className="brand__mark" aria-hidden="true">
            <circle cx="20" cy="20" r="17" />
            <ellipse cx="20" cy="20" rx="17" ry="7" transform="rotate(-28 20 20)" />
            <circle cx="20" cy="20" r="3" className="brand__core" />
          </svg>
          <div>
            <h1 className="brand__title">AI Poker Arena</h1>
            <p className="brand__sub">Deep Field I · six models · No-Limit Hold&apos;em 50/100</p>
          </div>
        </div>

        <div className="status-cluster" aria-live="polite">
          <span className={`pill pill--${run?.mode ?? "idle"}`} data-testid="mode-pill">
            {run ? (run.mode === "live" ? "LIVE · OpenRouter" : "PRACTICE · simulated decisions") : "IDLE"}
          </span>
          <span className="pill pill--quiet num" data-testid="hand-counter">
            {status ? `Hand ${status.currentHand?.handNo ?? status.completedHands} · ${status.completedHands}/${status.handsRequested} done` : "No hand"}
          </span>
          <span className="pill pill--quiet" data-testid="phase">
            {phase ? phaseText(phase, run?.finishReason ?? null) : "waiting"}
          </span>
          <span className={`conn conn--${state.connection}`} data-testid="connection">
            <span className="conn__dot" aria-hidden="true" />
            {state.connection === "live" ? "Connected" : state.connection === "connecting" ? "Connecting" : state.connection === "reconnecting" ? "Reconnecting…" : "Offline"}
          </span>
        </div>

        <div className="account" data-testid="account">
          {auth?.signedIn ? (
            <>
              <span className="account__name">Playing as {auth.displayName}</span>
              <button className="btn btn--ghost btn--icon" onClick={() => void signOut()} data-testid="signout">
                Sign out
              </button>
            </>
          ) : (
            <button className="btn btn--ghost" onClick={() => setSignInOpen(true)} data-testid="signin">
              Sign in to play
            </button>
          )}
        </div>

        <nav className="controls" aria-label="Game controls">
          <button className="btn btn--primary" onClick={() => setDialogOpen(true)} disabled={active || busy} data-testid="start">
            Start AI Game
          </button>
          <button className="btn" onClick={() => setModelsOpen(true)} disabled={busy} data-testid="models">
            Models
          </button>
          <a className="btn" href="/review" data-testid="review-link">
            Review
          </a>
          <button className="btn" onClick={() => act("pause")} disabled={phase !== "running" || busy} data-testid="pause">
            Pause after hand
          </button>
          <button className="btn" onClick={() => act("resume")} disabled={phase !== "paused" || busy} data-testid="resume">
            Resume
          </button>
          <button className="btn" onClick={() => act("stop")} disabled={!active || phase === "stopping" || busy} data-testid="stop">
            Stop after hand
          </button>
          <button className="btn btn--ghost" onClick={watchLive} data-testid="watch">
            Watch Live
          </button>
          <button className="btn btn--ghost btn--icon" onClick={() => setMotionOff((m) => !m)} aria-pressed={motionOff} title="Reduce motion" data-testid="motion">
            Motion {motionOff ? "off" : "on"}
          </button>
        </nav>
      </header>

      {notice && (
        <div className={`notice notice--${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
          <button className="notice__close" onClick={() => setNotice(null)} aria-label="Dismiss">
            ×
          </button>
        </div>
      )}
      {state.connection === "reconnecting" && displayed && (
        <div className="notice notice--info" role="status">
          Reconnecting… the table will resynchronize automatically.
        </div>
      )}

      <main className="main">
        <div className="table-col" ref={tableRef} id="table" tabIndex={-1}>
          <Table
            view={displayed}
            roster={roster}
            playing={playing}
            lastResult={lastResult}
            telemetry={state.telemetry}
            actions={actions}
            mySeat={you?.seat ?? null}
            myCards={you?.view && you.view.handId && you.view.handId === displayed?.handId ? you.view.you.holeCards : null}
            revealed={
              you?.reveal && you.reveal.handId !== null && you.reveal.handId === displayed?.handId
                ? Object.fromEntries(you.reveal.seats.map((x) => [x.seat, x.cards]))
                : null
            }
            serverOffsetMs={state.serverOffsetMs}
            idleMessage={idleMessage}
            reducedMotion={reducedMotion}
          />
          {you && you.view?.you.legal && you.turn && (
            <ActionBar key={you.turn.turnId} you={you} send={send} pending={actionPending === you.turn.turnId} onSent={() => setActionPending(you.turn!.turnId)} />
          )}
          {you && <PlayerPanel you={you} send={send} connected={state.connection === "live"} />}
          <div className="specbar">
            <div className="specbar__stats">
              <Stat label="Hand" value={displayed ? `#${displayed.handNo}` : "—"} testId="stat-hand" />
              <Stat label="Table" value={displayed ? displayed.status.replace(/_/g, " ") : "—"} />
              <Stat label="API cost (reported)" value={usd(totalCost)} testId="stat-cost" />
              <Stat label="Charged to budget" value={status ? `${usd(status.cost.estimatedUsd)}${run?.mode === "live" && status.cost.sessionCapUsd !== null ? ` of $${status.cost.sessionCapUsd}` : ""}` : "—"} />
              <Stat label="Mean latency" value={seconds(meanLatency)} />
              <Stat label="Fallbacks" value={status ? String(status.decisions.fallbacks) : "—"} warn={Boolean(status && status.decisions.fallbacks > 0)} />
              <Stat label="Chips" value={status ? (status.chips.allBalanced ? "balanced" : "IMBALANCE") : "—"} warn={Boolean(status && !status.chips.allBalanced)} />
            </div>
            <div className="seat-cta">
              <button
                className="btn btn--seat"
                disabled={!active || Boolean(auth?.signedIn && you && !you.canSeat)}
                aria-describedby="seat-note"
                onClick={() => (auth?.signedIn ? setSeatOpen(true) : setSignInOpen(true))}
                data-testid="take-seat"
              >
                Take a Seat
              </button>
              <span id="seat-note" className="seat-cta__note">
                {!active
                  ? "Seats open while a game runs"
                  : !auth?.signedIn
                    ? "Sign in to play against the models"
                    : you && (you.seat !== null || you.pendingSeat !== null)
                      ? "You have a seat"
                      : you && !you.canSeat
                        ? "The human seat is taken"
                        : "Replace a model from the next hand"}
              </span>
            </div>
          </div>
        </div>
        <Rail
          log={state.log}
          roster={roster}
          status={status}
          hands={state.hands}
          view={displayed}
          runId={run?.runId ?? null}
          {...(you && "revealOff" in you ? { thinking: { insights: insights.filter((i) => i.runId === run?.runId), off: you.revealOff ?? null } } : {})}
        />
      </main>

      <div className="sr-only" aria-live="polite">
        {announce}
      </div>

      {signInOpen && (
        <SignInDialog
          onClose={() => setSignInOpen(false)}
          onSignedIn={(name) => {
            setSignInOpen(false);
            authRef.current = true;
            setAuth({ signedIn: true, displayName: name });
            socketRef.current?.reconnect(); // re-open the connection authenticated
          }}
        />
      )}
      {seatOpen && <SeatDialog view={displayed} roster={roster} send={send} onClose={() => setSeatOpen(false)} />}
      {dialogOpen && (
        <StartDialog
          onClose={() => setDialogOpen(false)}
          onStarted={(text) => {
            setDialogOpen(false);
            setNotice({ text, tone: "info" });
          }}
          onChangeModels={() => {
            setDialogOpen(false);
            setModelsOpen(true);
          }}
        />
      )}
      {modelsOpen && <ModelsDialog onClose={() => setModelsOpen(false)} onSaved={(text) => setNotice({ text, tone: "info" })} />}
    </div>
  );
}

function phaseText(phase: string, reason: string | null): string {
  switch (phase) {
    case "running":
      return "running";
    case "pausing":
      return "pausing after this hand";
    case "paused":
      return "paused";
    case "stopping":
      return "stopping after this hand";
    case "finished":
      return `finished${reason ? ` · ${reason}` : ""}`;
    default:
      return phase;
  }
}

function Stat({ label, value, warn = false, testId }: { label: string; value: string; warn?: boolean; testId?: string }) {
  return (
    <div className="stat">
      <span className="stat__label">{label}</span>
      <span className={`stat__value num${warn ? " warn" : ""}`} data-testid={testId}>
        {value}
      </span>
    </div>
  );
}

/* ── Start dialog: practice is free; live requires a quote and a typed confirmation ── */

function StartDialog({ onClose, onStarted, onChangeModels }: { onClose: () => void; onStarted: (text: string) => void; onChangeModels: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<"practice" | "live">("practice");
  const [hands, setHands] = useState(20);
  const [liveHands, setLiveHands] = useState(10);
  const [maxUsd, setMaxUsd] = useState(0.25);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The saved AI lineup: what this game will play (frozen when it starts).
  const [lineup, setLineup] = useState<ModelsState | null>(null);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    void control("/api/lineup").then((r) => r.ok && setLineup(r.body as unknown as ModelsState));
  }, []);
  const labelOf = (id: string) => lineup?.models.find((m) => m.id === id)?.label ?? id;
  const presetLabel = lineup?.settings.preset ? (lineup.presets.find((p) => p.name === lineup.settings.preset)?.label ?? lineup.settings.preset) : "Custom";
  // Any change to the live settings invalidates the quote and the confirmation.
  useEffect(() => {
    setQuote(null);
    setTyped("");
  }, [liveHands, maxUsd, mode]);

  const quoteValid = quote !== null && quote.hands === liveHands && quote.maxUsd === maxUsd && quote.expiresAt > Date.now();
  const capTooLow = quoteValid && quote!.capGuide !== undefined && maxUsd < quote!.capGuide.minimumUsd;
  const canStartLive = quoteValid && quote!.keyConfigured && quote!.liveReady !== false && !capTooLow && typed === LIVE_CONFIRMATION_PHRASE && !busy;

  const getQuote = async () => {
    setError(null);
    setBusy(true);
    const r = await control(`/api/quote?hands=${liveHands}&maxUsd=${maxUsd}`);
    setBusy(false);
    if (r.ok) setQuote(r.body as unknown as Quote);
    else setError(String(r.body.error ?? "Could not get an estimate"));
  };

  const start = async () => {
    setError(null);
    setBusy(true);
    const body = mode === "practice" ? { mode, hands } : { mode, hands: liveHands, maxUsd, quoteId: quote?.quoteId, confirmation: typed };
    const r = await control("/api/control/start", { method: "POST", body: JSON.stringify(body) });
    setBusy(false);
    if (r.ok) onStarted(mode === "practice" ? `Practice game started: ${hands} hands, no API calls.` : `Live session started: ${liveHands} hands, capped at $${maxUsd}.`);
    else setError(String(r.body.error ?? "Could not start"));
  };

  return (
    <dialog ref={ref} className="dialog" onClose={onClose} aria-labelledby="start-title" data-testid="start-dialog">
      <form method="dialog" className="dialog__inner" onSubmit={(e) => e.preventDefault()}>
        <h2 id="start-title" className="serif dialog__title">
          Start an AI game
        </h2>
        <div className="mode-pick" role="radiogroup" aria-label="Mode">
          <button type="button" role="radio" aria-checked={mode === "practice"} className={`mode${mode === "practice" ? " mode--on" : ""}`} onClick={() => setMode("practice")} data-testid="mode-practice">
            <span className="mode__title">Practice</span>
            <span className="mode__text">The real engine and table, with simulated decisions from a local stand-in for OpenRouter. No models are called. No cost.</span>
          </button>
          <button type="button" role="radio" aria-checked={mode === "live"} className={`mode mode--live${mode === "live" ? " mode--on" : ""}`} onClick={() => setMode("live")} data-testid="mode-live">
            <span className="mode__title">Live · billable</span>
            <span className="mode__text">The six models in your lineup through OpenRouter, billed to your key. Requires an estimate and a typed confirmation.</span>
          </button>
        </div>

        <div className="lineup-summary" data-testid="start-lineup">
          <div className="lineup-summary__top">
            <span>
              AI lineup: <strong>{lineup ? presetLabel : "…"}</strong>
              {lineup && <span className="num"> · {Math.round(lineup.settings.decisionTimeoutMs / 1000)} s per decision</span>}
            </span>
            <button type="button" className="btn btn--ghost btn--small" onClick={onChangeModels} data-testid="start-change-models">
              Change…
            </button>
          </div>
          {lineup && (
            <ol>
              {lineup.settings.seats.map((s, i) => (
                <li key={i}>{labelOf(s.modelId)}</li>
              ))}
            </ol>
          )}
        </div>

        {mode === "practice" ? (
          <div className="dialog__fields">
            <label className="field">
              <span>Hands</span>
              <input type="number" min={1} max={100} value={hands} onChange={(e) => setHands(clampInt(e.target.value, 1, 100))} data-testid="practice-hands" />
            </label>
          </div>
        ) : (
          <div className="dialog__fields">
            <div className="field-row">
              <label className="field">
                <span>Hands</span>
                <input type="number" min={1} max={100} value={liveHands} onChange={(e) => setLiveHands(clampInt(e.target.value, 1, 100))} data-testid="live-hands" />
              </label>
              <label className="field">
                <span>Session cap (USD)</span>
                <input type="number" min={0.01} max={5} step={0.01} value={maxUsd} onChange={(e) => setMaxUsd(Math.min(5, Math.max(0.01, Number(e.target.value) || 0.01)))} data-testid="live-cap" />
              </label>
            </div>
            <button type="button" className="btn" onClick={getQuote} disabled={busy} data-testid="get-quote">
              Get cost estimate
            </button>
            {quote && quoteValid && (
              <div className="quote" data-testid="quote">
                <dl>
                  <div>
                    <dt>Typical</dt>
                    <dd className="num">≈ {usd(quote.estimate.typicalUsd)}</dd>
                  </div>
                  <div>
                    <dt>Worst case</dt>
                    <dd className="num">≤ {usd(quote.estimate.worstCaseUsd)}</dd>
                  </div>
                  <div>
                    <dt>Hard stop</dt>
                    <dd className="num">${maxUsd} session cap</dd>
                  </div>
                  <div>
                    <dt>Ledger</dt>
                    <dd className="num">
                      {usd(quote.ledger.spentUsd)} spent of ${quote.ledger.totalUsd}
                    </dd>
                  </div>
                </dl>
                {quote.lineup && (
                  <table className="quote__seats num" data-testid="quote-seats">
                    <thead>
                      <tr>
                        <th scope="col">Seat</th>
                        <th scope="col">Model</th>
                        <th scope="col">≈ per decision</th>
                        <th scope="col">≤ per request</th>
                      </tr>
                    </thead>
                    <tbody>
                      {quote.lineup.seats.map((s) => (
                        <tr key={s.seat}>
                          <td>{s.seat + 1}</td>
                          <td>{s.label}</td>
                          <td>{usd(s.typicalPerDecisionUsd)}</td>
                          <td>{usd(s.perRequestWorstUsd)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                <p className="quote__notice">
                  {quote.notice} Per-decision cap: ${quote.estimate.perDecisionCapUsd}.
                </p>
                {quote.capGuide && (
                  <div className={capTooLow ? "quote__warn" : "quote__notice"} data-testid="cap-guide">
                    {capTooLow
                      ? `A $${maxUsd} cap would end this game during the first hand. Each request first reserves its worst case (up to ${usd(quote.capGuide.largestRequestUsd)} for ${quote.capGuide.largestRequestModel}). Minimum $${quote.capGuide.minimumUsd}; suggested $${quote.capGuide.suggestedUsd} for ${liveHands} hands.`
                      : `Suggested cap for ${liveHands} hands: $${quote.capGuide.suggestedUsd} (minimum $${quote.capGuide.minimumUsd}). Unused budget is not spent.`}
                    {maxUsd !== quote.capGuide.suggestedUsd && (
                      <button type="button" className="btn btn--ghost btn--small" onClick={() => setMaxUsd(quote.capGuide!.suggestedUsd)} data-testid="use-suggested-cap">
                        Use ${quote.capGuide.suggestedUsd}
                      </button>
                    )}
                  </div>
                )}
                {quote.liveReady === false && (
                  <p className="quote__warn" data-testid="quote-not-ready">
                    This lineup cannot be played live: {(quote.issues ?? []).join(" ")}
                  </p>
                )}
                {!quote.keyConfigured && <p className="quote__warn">The arena server has no OpenRouter key configured, so a live session cannot start.</p>}
                <label className="field">
                  <span>
                    Type <strong className="num">{LIVE_CONFIRMATION_PHRASE}</strong> to confirm billable inference
                  </span>
                  <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} data-testid="confirm-input" />
                </label>
              </div>
            )}
          </div>
        )}

        {error && (
          <p className="dialog__error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog__actions">
          <button type="button" className="btn btn--ghost" onClick={() => ref.current?.close()}>
            Cancel
          </button>
          {mode === "practice" ? (
            <button type="button" className="btn btn--primary" onClick={start} disabled={busy} data-testid="start-practice">
              Start practice game
            </button>
          ) : (
            <button type="button" className="btn btn--danger" onClick={start} disabled={!canStartLive} data-testid="start-live">
              Start live session
            </button>
          )}
        </div>
        <p className="dialog__fine">
          Practice and live games play {chips(10_000)}-chip stacks at 50/100. Pause and stop take effect at the end of the hand in progress.
        </p>
      </form>
    </dialog>
  );
}

function clampInt(v: string, min: number, max: number): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
}
