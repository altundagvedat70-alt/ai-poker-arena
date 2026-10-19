import type { ActionSource, DecisionSummary, HandResult, LiveStatus, PublicEvent, RunInfo, ServerMessage, SpectatorView } from "@arena/protocol";
import { actionVerb, chips, seconds, sourceLabel } from "./format";

/*
 * Client state for the spectator page: a pure reducer over validated server
 * messages. The server view in each message is authoritative; this reducer
 * never computes chips or pots itself. It only keeps the latest view, the
 * run and status, and a readable log and per-seat telemetry derived from the
 * public events and decision summaries.
 */

export type Connection = "connecting" | "live" | "reconnecting" | "offline";

export interface LogEntry {
  id: number;
  handNo: number;
  kind: "hand" | "street" | "action" | "result" | "system";
  seat: number | null;
  text: string;
  /** Latency, cost, fallback badges. */
  meta: string[];
  tone: "neutral" | "win" | "warn";
}

export interface SeatTelemetry {
  lastLatencyMs: number | null;
  lastCostUsd: number | null;
  lastSource: ActionSource | null;
}

export interface SeatAction {
  handNo: number;
  action: string;
  text: string;
  source: ActionSource;
}

export interface ArenaState {
  connection: Connection;
  run: RunInfo | null;
  status: LiveStatus | null;
  /** Latest authoritative view (the table display commits views through the animation queue). */
  view: SpectatorView | null;
  hands: HandResult[];
  decisions: DecisionSummary[];
  log: LogEntry[];
  telemetry: Record<number, SeatTelemetry>;
  lastAction: Record<number, SeatAction>;
  /** The seat to act and when its turn began (client clock). */
  turn: { seat: number; since: number } | null;
  /** Server-minus-client clock offset, from hello. */
  serverOffsetMs: number;
  nextLogId: number;
}

export const initialState: ArenaState = {
  connection: "connecting",
  run: null,
  status: null,
  view: null,
  hands: [],
  decisions: [],
  log: [],
  telemetry: {},
  lastAction: {},
  turn: null,
  serverOffsetMs: 0,
  nextLogId: 1,
};

const MAX_LOG = 160;
const MAX_HANDS = 30;
const MAX_DECISIONS = 60;

export type Action = { type: "message"; message: ServerMessage; now: number } | { type: "connection"; connection: Connection };

export function reduce(state: ArenaState, action: Action): ArenaState {
  if (action.type === "connection") return { ...state, connection: action.connection };
  const m = action.message;
  switch (m.type) {
    case "hello":
      return { ...state, serverOffsetMs: m.serverTime - action.now };
    case "snapshot": {
      const sameRun = state.run?.runId === m.run?.runId;
      const telemetry: Record<number, SeatTelemetry> = sameRun ? { ...state.telemetry } : {};
      for (const d of m.recentDecisions) telemetry[d.seat] = { lastLatencyMs: d.latencyMs, lastCostUsd: d.costUsd, lastSource: d.source };
      const turnSeat = m.view?.actionTo ?? null;
      return {
        ...state,
        connection: "live",
        run: m.run,
        status: m.status,
        view: m.view,
        hands: m.recentHands,
        decisions: m.recentDecisions,
        telemetry,
        lastAction: sameRun ? state.lastAction : {},
        log: sameRun ? state.log : [],
        turn: turnSeat !== null ? { seat: turnSeat, since: state.turn?.seat === turnSeat ? state.turn.since : action.now } : null,
      };
    }
    case "run": {
      const newRun = state.run?.runId !== m.run.runId;
      const base = newRun ? { ...state, hands: [], decisions: [], telemetry: {}, lastAction: {}, log: [], view: null, status: null, turn: null } : state;
      const text =
        m.run.phase === "running" && newRun
          ? `${m.run.mode === "live" ? "Live" : "Practice"} run started: ${m.run.handsRequested} hands`
          : m.run.phase === "finished"
            ? `Run finished: ${m.run.finishReason ?? "done"}`
            : `Run ${m.run.phase}`;
      return log({ ...base, run: m.run }, { handNo: base.view?.handNo ?? 0, kind: "system", seat: null, text, meta: [], tone: "neutral" });
    }
    case "status":
      return state.run?.runId === m.runId ? { ...state, status: m.status } : state;
    case "decision": {
      const d = m.decision;
      // The decision summary follows its ActionTaken event: annotate that log line with timing and cost.
      const logCopy = [...state.log];
      for (let i = logCopy.length - 1; i >= 0; i--) {
        const entry = logCopy[i]!;
        if (entry.kind === "action" && entry.seat === d.seat && entry.handNo === d.handNo) {
          if (!entry.meta.some((x) => / m?s$/.test(x))) logCopy[i] = { ...entry, meta: [seconds(d.latencyMs), ...(d.costUsd ? [costTag(d.costUsd)] : []), ...entry.meta] };
          break;
        }
      }
      return {
        ...state,
        log: logCopy,
        decisions: [...state.decisions, d].slice(-MAX_DECISIONS),
        telemetry: { ...state.telemetry, [d.seat]: { lastLatencyMs: d.latencyMs, lastCostUsd: d.costUsd, lastSource: d.source } },
      };
    }
    case "hand_result":
      return { ...state, hands: [...state.hands, m.result].slice(-MAX_HANDS) };
    case "you":
    case "command_result":
    case "session_ended":
    case "insight":
      return state; // player state lives with the player panel, not the spectator log
    case "event": {
      // Only the last event of a server transition carries the view; earlier ones keep the previous view.
      const view = m.view ?? state.view;
      return view ? onEvent({ ...state, view }, m.event, view, action.now) : state;
    }
  }
}

function onEvent(state: ArenaState, e: PublicEvent, view: SpectatorView, now: number): ArenaState {
  const nameOf = (seat: number) => {
    const occ = view.seats.find((s) => s.seat === seat)?.occupant;
    return occ ? (occ.kind === "ai" ? occ.label : occ.displayName) : `Seat ${seat}`;
  };
  switch (e.type) {
    case "HandStarted":
      return log({ ...state, lastAction: {}, turn: null }, { handNo: e.handNo, kind: "hand", seat: null, text: `Hand #${e.handNo}`, meta: [`blinds ${e.smallBlind}/${e.bigBlind}`], tone: "neutral" });
    case "TurnStarted":
      return { ...state, turn: { seat: e.seat, since: now } };
    case "ActionTaken": {
      const text = actionVerb(e.action, e.chipsAdded, e.streetBet, e.allIn);
      const meta: string[] = [];
      const note = sourceLabel(e.source);
      if (note) meta.push(note);
      const next = {
        ...state,
        turn: state.turn?.seat === e.seat ? null : state.turn,
        lastAction: { ...state.lastAction, [e.seat]: { handNo: view.handNo, action: e.allIn ? "all_in" : e.action, text, source: e.source } },
      };
      return log(next, { handNo: view.handNo, kind: "action", seat: e.seat, text: `${nameOf(e.seat)} ${text}`, meta, tone: e.source.startsWith("fallback_") ? "warn" : "neutral" });
    }
    case "StreetDealt":
      return log(
        { ...state, lastAction: Object.fromEntries(Object.entries(state.lastAction).filter(([, a]) => a.action === "fold" || a.action === "all_in")) },
        { handNo: view.handNo, kind: "street", seat: null, text: e.street.toUpperCase(), meta: [e.cards.join(" ")], tone: "neutral" },
      );
    case "Showdown":
      return log(state, { handNo: view.handNo, kind: "street", seat: null, text: "SHOWDOWN", meta: e.hands.map((h) => `S${h.seat} ${h.cards.join(" ")}`), tone: "neutral" });
    case "HandEnded": {
      const total = new Map<number, number>();
      for (const w of e.winners) total.set(w.seat, (total.get(w.seat) ?? 0) + w.amount);
      const rank = e.winners.find((w) => w.handRank)?.handRank;
      let next: ArenaState = { ...state, turn: null };
      for (const [seat, amount] of total) {
        next = log(next, { handNo: view.handNo, kind: "result", seat, text: `${nameOf(seat)} wins ${chips(amount)}`, meta: rank ? [rank] : [], tone: "win" });
      }
      return next;
    }
    case "TableStatusChanged":
      return e.status === "paused" ? log(state, { handNo: view.handNo, kind: "system", seat: null, text: "Table paused", meta: [e.reason], tone: "neutral" }) : state;
    default:
      return state;
  }
}

function log(state: ArenaState, entry: Omit<LogEntry, "id">): ArenaState {
  return { ...state, nextLogId: state.nextLogId + 1, log: [...state.log, { ...entry, id: state.nextLogId }].slice(-MAX_LOG) };
}

function costTag(usd: number): string {
  return usd < 0.0001 ? `$${usd.toFixed(6)}` : `$${usd.toFixed(5)}`;
}
