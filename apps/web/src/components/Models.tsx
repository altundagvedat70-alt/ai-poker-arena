"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { LineupEvaluation, LineupSettings, ModelInfo, ModelsState, ReasoningEffortName, SeatSetting } from "@arena/protocol";
import { usd } from "@/lib/live/format";

/*
 * Models / Settings (owner-only): which OpenRouter model plays each AI seat,
 * with its reasoning effort and output budget, and the table's decision
 * timeout and per-decision cost cap. The arena validates and stores the
 * lineup; a game plays the lineup it started with, so saving during a game
 * changes only the next one. Estimates come from the arena (prices are the
 * higher of the configured snapshot and the live catalog).
 */

export const PROBE_CONFIRMATION_PHRASE = "RUN MODEL CHECK";

async function call(path: string, init?: RequestInit): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const res = await fetch(path, { ...init, headers: { "content-type": "application/json", "x-arena-operator": "1" }, cache: "no-store" });
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // Non-JSON error page.
  }
  return { ok: res.ok, status: res.status, body };
}

const TIERS: { tier: ModelInfo["tier"]; label: string }[] = [
  { tier: "economy", label: "Economy" },
  { tier: "balanced", label: "Balanced" },
  { tier: "frontier", label: "Frontier" },
];

function price(m: ModelInfo): string {
  return `$${m.pricePerMTok.input} / $${m.pricePerMTok.output} per M tokens`;
}

function availabilityText(m: ModelInfo): { text: string; warn: boolean } {
  switch (m.availability.status) {
    case "available":
      return { text: "available", warn: false };
    case "unchecked":
      return { text: "not checked", warn: false };
    default:
      return { text: m.availability.detail ?? m.availability.status, warn: true };
  }
}

interface ProbeResult {
  legal: boolean;
  source: string;
  action: string;
  latencyMs: number;
  costUsd: number | null;
  errorClass: string | null;
  mode: string;
}

export function ModelsDialog({ onClose, onSaved }: { onClose: () => void; onSaved: (text: string) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [state, setState] = useState<ModelsState | null>(null);
  const [draft, setDraft] = useState<LineupSettings | null>(null);
  const [evaluation, setEvaluation] = useState<LineupEvaluation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checks, setChecks] = useState<Record<number, ProbeResult | { error: string } | "running">>({});
  const [liveCheckSeat, setLiveCheckSeat] = useState<number | null>(null);
  const [typed, setTyped] = useState("");

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    void (async () => {
      const r = await call("/api/lineup");
      if (!r.ok) return setError(String(r.body.error ?? "Could not load the models"));
      const s = r.body as unknown as ModelsState;
      setState(s);
      setDraft(s.settings);
      setEvaluation(s.evaluation);
    })();
  }, []);

  const dirty = useMemo(() => state !== null && draft !== null && JSON.stringify(draft) !== JSON.stringify(state.settings), [state, draft]);

  // Re-evaluate unsaved edits (estimates and checks; the server saves nothing).
  useEffect(() => {
    if (!draft || !dirty) {
      if (state && !dirty) setEvaluation(state.evaluation);
      return;
    }
    const t = setTimeout(() => {
      void call("/api/lineup/evaluate", { method: "POST", body: JSON.stringify({ settings: draft }) }).then((r) => {
        if (r.ok) setEvaluation(r.body as unknown as LineupEvaluation);
      });
    }, 250);
    return () => clearTimeout(t);
  }, [draft, dirty, state]);

  const models = state?.models ?? [];
  const byId = useMemo(() => new Map(models.map((m) => [m.id, m])), [models]);

  const edit = (f: (d: LineupSettings) => LineupSettings) => setDraft((d) => (d ? { ...f(structuredClone(d)), preset: null } : d));
  const setSeat = (seat: number, setting: SeatSetting) =>
    edit((d) => {
      d.seats[seat] = setting;
      return d;
    });

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    const r = await call("/api/lineup", { method: "POST", body: JSON.stringify({ settings: draft }) });
    setBusy(false);
    if (!r.ok) return setError(String(r.body.error ?? "Could not save"));
    const s = r.body as unknown as ModelsState;
    setState(s);
    setDraft(s.settings);
    setEvaluation(s.evaluation);
    onSaved(s.runActive ? "AI lineup saved. It applies from the next game." : "AI lineup saved.");
  };

  const recheck = async () => {
    setBusy(true);
    const r = await call("/api/lineup/catalog", { method: "POST" });
    setBusy(false);
    if (!r.ok) return setError(String(r.body.error ?? "Catalog check failed"));
    const s = r.body as unknown as ModelsState;
    setState((old) => (old ? { ...s, settings: old.settings } : s));
  };

  const probe = async (seat: number, mode: "practice" | "live") => {
    setChecks((c) => ({ ...c, [seat]: "running" }));
    const r = await call("/api/control/probe", { method: "POST", body: JSON.stringify({ mode, seat, ...(mode === "live" ? { confirmation: typed } : {}) }) });
    setLiveCheckSeat(null);
    setTyped("");
    setChecks((c) => ({ ...c, [seat]: r.ok ? (r.body as unknown as ProbeResult) : { error: String(r.body.error ?? "Check failed") } }));
  };

  const ev = evaluation;
  const errors = ev?.issues.filter((i) => i.level === "error") ?? [];

  return (
    <dialog ref={ref} className="dialog dialog--wide" onClose={onClose} aria-labelledby="models-title" data-testid="models-dialog">
      <form method="dialog" className="dialog__inner" onSubmit={(e) => e.preventDefault()}>
        <div className="models__head">
          <h2 id="models-title" className="serif dialog__title">
            AI opponents
          </h2>
          <p className="dialog__fine">
            Choose the model in each AI seat. The lineup is stored on the server; each game keeps the lineup it started with
            {state?.runActive ? ", so changes saved now apply from the next game" : ""}. You can take over any AI seat at the table.
          </p>
        </div>

        {!state || !draft ? (
          <p className="dialog__fine">{error ?? "Loading models…"}</p>
        ) : (
          <>
            <div className="presets" role="group" aria-label="Presets">
              {state.presets.map((p) => (
                <button
                  key={p.name}
                  type="button"
                  className={`mode${draft.preset === p.name ? " mode--on" : ""}`}
                  onClick={() => setDraft(structuredClone(p.settings))}
                  aria-pressed={draft.preset === p.name}
                  data-testid={`preset-${p.name}`}
                >
                  <span className="mode__title">{p.label}</span>
                  <span className="mode__text">{p.description}</span>
                </button>
              ))}
            </div>

            <p className="catalog-line" data-testid="catalog-line">
              <span>
                {state.catalog.error
                  ? state.catalog.error
                  : state.catalog.checkedAt
                    ? `OpenRouter catalog checked ${new Date(state.catalog.checkedAt).toLocaleTimeString()}`
                    : "OpenRouter catalog not checked"}
                {` · prices from ${state.catalog.snapshot}`}
              </span>
              <button type="button" className="btn btn--ghost btn--small" onClick={recheck} disabled={busy} data-testid="catalog-recheck">
                Re-check
              </button>
            </p>

            <ol className="lineup">
              {draft.seats.map((setting, seat) => {
                const m = byId.get(setting.modelId);
                const est = ev?.seats.find((s) => s.seat === seat);
                const avail = m ? availabilityText(m) : { text: "unknown model", warn: true };
                const issues = ev?.issues.filter((i) => i.seat === seat) ?? [];
                const check = checks[seat];
                return (
                  <li key={seat} className="lineup__seat" data-testid={`lineup-seat-${seat}`}>
                    <div className="lineup__top">
                      <span className="lineup__no">Seat {seat + 1}</span>
                      <span className={`badge${avail.warn ? " badge--warn" : ""}`} data-testid={`seat-availability-${seat}`}>
                        {avail.text}
                      </span>
                    </div>
                    <label className="field">
                      <span className="sr-only">Model for seat {seat + 1}</span>
                      <select value={setting.modelId} onChange={(e) => setSeat(seat, { modelId: e.target.value })} data-testid={`seat-model-${seat}`}>
                        {TIERS.map(({ tier, label }) => (
                          <optgroup key={tier} label={label}>
                            {models
                              .filter((x) => x.tier === tier)
                              .map((x) => (
                                <option key={x.id} value={x.id} disabled={x.availability.status !== "available" && x.availability.status !== "unchecked" && x.id !== setting.modelId}>
                                  {x.label}
                                </option>
                              ))}
                          </optgroup>
                        ))}
                      </select>
                    </label>
                    {m && (
                      <>
                        <p className="lineup__price num">{price(m)}</p>
                        <div className="lineup__opts">
                          {m.reasoning.supported && m.reasoning.efforts.length > 0 ? (
                            <label className="field">
                              <span>Reasoning</span>
                              <select
                                value={setting.effort === undefined ? "" : setting.effort === null ? "provider" : setting.effort}
                                onChange={(e) => {
                                  const v = e.target.value;
                                  const { effort: _e, ...rest } = setting;
                                  setSeat(seat, v === "" ? rest : { ...rest, effort: v === "provider" ? null : (v as ReasoningEffortName) });
                                }}
                                data-testid={`seat-effort-${seat}`}
                              >
                                <option value="">Default ({m.reasoning.configured})</option>
                                <option value="provider">Provider default ({m.reasoning.providerDefault ?? "unspecified"})</option>
                                {m.reasoning.efforts.map((e) => (
                                  <option key={e} value={e}>
                                    {e}
                                  </option>
                                ))}
                              </select>
                            </label>
                          ) : (
                            <p className="field lineup__static">
                              <span>Reasoning</span>
                              <span>{m.reasoning.configured}</span>
                            </p>
                          )}
                          <label className="field">
                            <span>Max output tokens</span>
                            <input
                              type="number"
                              inputMode="numeric"
                              min={state.limits.maxTokens.min}
                              max={m.maxTokensCeiling}
                              step={128}
                              placeholder={String(m.maxTokens)}
                              value={setting.maxTokens ?? ""}
                              onChange={(e) => {
                                const { maxTokens: _t, ...rest } = setting;
                                const n = Math.round(Number(e.target.value));
                                setSeat(seat, e.target.value === "" || !Number.isFinite(n) ? rest : { ...rest, maxTokens: n });
                              }}
                              data-testid={`seat-tokens-${seat}`}
                            />
                          </label>
                        </div>
                        {est && (
                          <p className="lineup__est num" data-testid={`seat-estimate-${seat}`}>
                            ≈ {usd(est.typicalPerDecisionUsd)} per decision · ≤ {usd(est.perRequestWorstUsd)} per request
                          </p>
                        )}
                        <p className="lineup__note">
                          {m.observedLatency
                            ? `Observed here: ${(m.observedLatency.p50Ms / 1000).toFixed(1)} s median, ${(m.observedLatency.p90Ms / 1000).toFixed(1)} s p90 (${m.observedLatency.decisions} live decisions). `
                            : ""}
                          {m.latencyNote}
                        </p>
                        {issues.map((i, k) => (
                          <p key={k} className={i.level === "error" ? "dialog__error" : "lineup__warn"}>
                            {i.message}
                          </p>
                        ))}
                        <div className="lineup__check">
                          <button type="button" className="btn btn--small" disabled={dirty || check === "running" || state.runActive} onClick={() => void probe(seat, "practice")} data-testid={`seat-check-${seat}`}>
                            Practice check
                          </button>
                          <button
                            type="button"
                            className="btn btn--ghost btn--small"
                            disabled={dirty || check === "running" || state.runActive}
                            onClick={() => {
                              setLiveCheckSeat(liveCheckSeat === seat ? null : seat);
                              setTyped("");
                            }}
                            data-testid={`seat-livecheck-${seat}`}
                          >
                            Live check…
                          </button>
                        </div>
                        {liveCheckSeat === seat && (
                          <div className="quote">
                            <p className="quote__notice">
                              One real decision from {m.label} on a sample hand, billed to your key: at most {usd(est?.perRequestWorstUsd ?? null)} per request,
                              capped at ${draft.maxPerDecisionUsd} and counted in the ledger.
                            </p>
                            <label className="field">
                              <span>
                                Type <strong className="num">{PROBE_CONFIRMATION_PHRASE}</strong> to confirm
                              </span>
                              <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} data-testid={`seat-livecheck-input-${seat}`} />
                            </label>
                            <button type="button" className="btn btn--danger btn--small" disabled={typed !== PROBE_CONFIRMATION_PHRASE} onClick={() => void probe(seat, "live")} data-testid={`seat-livecheck-run-${seat}`}>
                              Run live check
                            </button>
                          </div>
                        )}
                        {dirty && <p className="lineup__note">Save the lineup to check this seat.</p>}
                        {check && (
                          <p className={`lineup__result${check !== "running" && ("error" in check || !check.legal) ? " lineup__result--bad" : ""}`} data-testid={`seat-check-result-${seat}`}>
                            {check === "running"
                              ? "Checking…"
                              : "error" in check
                                ? check.error
                                : check.legal
                                  ? `Legal action (${check.action}) in ${(check.latencyMs / 1000).toFixed(1)} s${check.mode === "live" ? ` · ${usd(check.costUsd)}` : " · practice, no cost"}`
                                  : `No legal answer: ${check.source}${check.errorClass ? ` (${check.errorClass})` : ""}`}
                          </p>
                        )}
                      </>
                    )}
                  </li>
                );
              })}
            </ol>

            <div className="field-row">
              <label className="field">
                <span>Decision timeout (seconds)</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={state.limits.decisionTimeoutMs.min / 1000}
                  max={state.limits.decisionTimeoutMs.max / 1000}
                  value={Math.round(draft.decisionTimeoutMs / 1000)}
                  onChange={(e) => edit((d) => ({ ...d, decisionTimeoutMs: Math.round(Number(e.target.value) || 0) * 1000 }))}
                  data-testid="lineup-timeout"
                />
              </label>
              <label className="field">
                <span>Per-decision cap (USD)</span>
                <input
                  type="number"
                  inputMode="decimal"
                  min={state.limits.maxPerDecisionUsd.min}
                  max={state.limits.maxPerDecisionUsd.max}
                  step={0.005}
                  value={draft.maxPerDecisionUsd}
                  onChange={(e) => edit((d) => ({ ...d, maxPerDecisionUsd: Number(e.target.value) || 0 }))}
                  data-testid="lineup-cap"
                />
              </label>
            </div>

            {ev && (
              <div className="quote" data-testid="lineup-estimate">
                <dl>
                  <div>
                    <dt>Typical per hand</dt>
                    <dd className="num">≈ {usd(ev.perHandTypicalUsd)}</dd>
                  </div>
                  <div>
                    <dt>Worst case per hand</dt>
                    <dd className="num">≤ {usd(ev.perHandWorstUsd)}</dd>
                  </div>
                </dl>
                <p className="quote__notice">
                  {ev.liveReady ? "Ready for live play (each live game still needs a quote, a session cap and the typed confirmation)." : "Practice only until the issues above are resolved."} Practice games never call a model and cost
                  nothing.
                </p>
                {ev.issues
                  .filter((i) => i.seat === null)
                  .map((i, k) => (
                    <p key={k} className={i.level === "error" ? "dialog__error" : "lineup__warn"}>
                      {i.message}
                    </p>
                  ))}
              </div>
            )}
          </>
        )}

        {error && state && (
          <p className="dialog__error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog__actions">
          <button type="button" className="btn btn--ghost" onClick={() => ref.current?.close()} data-testid="models-close">
            {dirty ? "Discard" : "Close"}
          </button>
          <button type="button" className="btn btn--primary" onClick={save} disabled={!dirty || busy || errors.length > 0} data-testid="models-save">
            Save lineup
          </button>
        </div>
      </form>
    </dialog>
  );
}
