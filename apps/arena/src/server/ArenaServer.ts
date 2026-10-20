import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { BudgetManager, type CatalogEntry, type ModelRegistry } from "@arena/ai";
import type { ArenaDb } from "@arena/db";
import { PostgresBudget } from "../accounting/PostgresBudget";
import {
  ClientMessageSchema,
  LIVE_CONFIRMATION_PHRASE,
  LiveStatusSchema,
  RunInfoSchema,
  ServerMessageSchema,
  SpectatorViewSchema,
  StartRequestSchema,
  type Quote,
  type StartRequest,
} from "@arena/protocol";
import { DECISIONS_PER_HAND, LIMITS, estimates, runEstimate } from "../runs/shared";
import { LineupService } from "./lineup";
import { probeModel, PROBE_CONFIRMATION_PHRASE } from "./probe";
import { listReviewRuns, reviewRun } from "./review";
import { ArenaSession } from "./ArenaSession";
import { handDetail, listHands } from "./history";
import type { TableLease } from "./ownership";
import { PlayerAuth, validDisplayName, type PlayerIdentity } from "./players";
import { projectForSeat } from "@arena/projector";
import type { ActionIntent, ClientMessage, DecisionInsight, Reveal, ServerMessage } from "@arena/protocol";
import { SpectatorHub } from "./SpectatorHub";

/*
 * The arena's network edge.
 *
 *   WS   /live                       spectator channel (read-only, public information only)
 *   GET  /api/health                 liveness
 *   GET  /api/state                  current run, spectator view and status (public)
 *   GET  /api/hands[?limit&before]   saved completed hands (public; needs persistence)
 *   GET  /api/hands/:id              one saved hand: public events, decision timing and cost
 *   GET  /api/quote?hands=&maxUsd=   operator: live cost estimate and a single-use quote id
 *   POST /api/control/start          operator: start a practice or live run
 *   POST /api/control/pause|resume|stop  operator: at the next hand boundary
 *   GET  /api/lineup                 operator: models, presets, the saved AI lineup and its estimate
 *   POST /api/lineup                 operator: save the AI lineup (applies to the next run)
 *   POST /api/lineup/evaluate        operator: estimate and check unsaved lineup settings (saves nothing)
 *   POST /api/lineup/catalog         operator: re-check the OpenRouter catalog now (public, free)
 *   POST /api/control/probe          operator: one decision from one model on a sample hand (live: billable, confirmed)
 *   GET  /api/review[?limit]         operator: finished games (owner review)
 *   GET  /api/review/:runId          operator: one finished game: every card, every decision's reasoning, stats
 *
 * Operator routes need `Authorization: Bearer <ARENA_OPERATOR_TOKEN>`. The web
 * app's server holds that token and proxies; browsers never see it. Without a
 * configured token, every operator route is refused.
 *
 * Nothing starts on its own: a run begins only on an explicit start request,
 * and a live (billable) run additionally needs a fresh quote for exactly those
 * settings plus the typed confirmation phrase. The OpenRouter key stays in
 * this process.
 */

export interface ArenaServerOptions {
  registry: ModelRegistry;
  ledgerPath: string;
  statusDir?: string;
  /** Read at start time, so the key is looked up only when a live run is requested. */
  apiKey: () => string | undefined;
  operatorToken: string | undefined;
  /** Browser origins allowed to open the spectator socket. */
  allowedOrigins: string[];
  pacing?: { minThinkDisplayMs: number; interHandMs: number; practiceLatencyMs: number };
  /** Persistence (optional): every run is recorded, and saved hands are served. */
  db?: ArenaDb;
  /** What crash recovery did at startup, for /api/health. */
  recovery?: { voidedHands: number; closedSessions: number } | null;
  /** Table ownership (M4): only the lease owner runs games; others stand by. */
  lease?: TableLease;
  /** Human seats (M4). */
  humans?: { maxHumans: number; actionMs: number; disconnectGraceMs: number; sessionTtlMs?: number };
  /**
   * "open" (local development): anyone may watch; guests may sign in.
   * "owner" (deployment): one owner passphrase; even watching needs the owner's session.
   */
  access?: { mode: "open" } | { mode: "owner"; ownerPassphraseHash: string; ownerName: string };
  /** The table key the lineup is stored under (defaults to the lease key, then "default"). */
  tableKey?: string;
  /** OpenRouter's public catalog, for availability and price checks. Omitted or null: no checks (tests). */
  fetchCatalog?: (() => Promise<CatalogEntry[]>) | null;
}

const MAX_HUMANS = 1;

const QUOTE_TTL_MS = 5 * 60_000;
const MAX_BODY = 4_096;
const CLIENT_MSGS_PER_SECOND = 20;
const RATE_BURST = 40;
/** Refused messages (net of accepted ones) before a connection is closed as abusive. */
const RATE_ABUSE = 200;

export class ArenaServer {
  readonly hub: SpectatorHub;
  private session: ArenaSession | null = null;
  /** Held before any asynchronous start/probe work; competing commands are refused. */
  private controlBusy = false;
  private closing = false;
  private readonly quotes = new Map<string, { hands: number; maxUsd: number; expiresAt: number; lineupHash: string }>();
  private lineupService: LineupService | null = null;
  /** This run's AI decisions with rationale and reasoning, for the owner's insight channel. */
  private insights: DecisionInsight[] = [];
  /** Insights already sent, per owner socket. */
  private readonly insightsSent = new Map<WebSocket, number>();
  /** Users who held or requested a seat in this run: no reveal for them until the next run. */
  private readonly seatedThisRun = new Set<string>();
  private http: Server | null = null;
  private wss: WebSocketServer | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  /** Sessions started, by mode (tests assert nothing billable starts unasked). */
  readonly started = { practice: 0, live: 0, probes: 0 };
  readonly players: PlayerAuth;
  /** Authenticated player connections. */
  private readonly playerSockets = new Map<WebSocket, PlayerIdentity>();
  /** Recently applied action ids per user, so a resent action is not applied twice. */
  private readonly recentActions = new Map<string, Map<string, { ok: boolean; error: string | null }>>();

  constructor(private readonly o: ArenaServerOptions) {
    this.players = new PlayerAuth(o.db, o.humans?.sessionTtlMs);
    this.hub = new SpectatorHub({
      run: () => this.session?.runInfo ?? null,
      view: () => this.session?.spectatorView() ?? null,
      status: () => this.session?.statusSnapshot() ?? null,
    });
  }

  get currentSession(): ArenaSession | null {
    return this.session;
  }

  /** The owner's AI lineup (created on listen). */
  get lineups(): LineupService {
    if (!this.lineupService) throw new Error("the arena server is not listening");
    return this.lineupService;
  }

  async listen(port: number, host = "127.0.0.1"): Promise<{ port: number }> {
    this.lineupService = await LineupService.create({
      registry: this.o.registry,
      ...(this.o.db ? { db: this.o.db } : {}),
      ...(this.o.lease ? { lease: this.o.lease } : {}),
      tableKey: this.o.tableKey ?? this.o.lease?.key ?? "default",
      filePath: join(dirname(this.o.ledgerPath), "lineup.json"),
      fetchCatalog: this.o.fetchCatalog ?? null,
    });
    this.http = createServer((req, res) => {
      this.route(req, res).catch((error: unknown) => {
        console.error(`request failed: ${(error as Error).name}`);
        if (!res.headersSent) this.json(res, 500, { error: "internal error" });
      });
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 1_024 });
    this.http.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://arena");
      const origin = req.headers.origin;
      if (url.pathname !== "/live" || (origin !== undefined && !this.o.allowedOrigins.includes(origin))) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss!.handleUpgrade(req, socket, head, (ws) => this.onSpectator(ws));
    });
    this.heartbeat = setInterval(() => {
      for (const ws of this.wss?.clients ?? []) {
        const alive = ws as WebSocket & { isAlive?: boolean };
        if (alive.isAlive === false) {
          ws.terminate();
          continue;
        }
        alive.isAlive = false;
        ws.ping();
      }
    }, 15_000);
    await new Promise<void>((resolve) => this.http!.listen(port, host, resolve));
    const address = this.http.address();
    return { port: typeof address === "object" && address ? address.port : port };
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.session && !this.session.finished) {
      this.session.stopAfterHand();
      await Promise.race([this.session.done, new Promise((r) => setTimeout(r, 2_000))]);
      if (!this.session.finished) await this.session.halt("server shutdown interrupted the run");
    }
    for (const ws of this.wss?.clients ?? []) ws.terminate();
    this.wss?.close();
    await new Promise<void>((resolve) => (this.http ? this.http.close(() => resolve()) : resolve()));
  }

  private onSpectator(ws: WebSocket): void {
    const alive = ws as WebSocket & { isAlive?: boolean };
    alive.isAlive = true;
    ws.on("pong", () => (alive.isAlive = true));
    // Owner access: nothing (not even the public table) until the connection authenticates.
    const gated = this.o.access?.mode === "owner";
    let attached = false;
    let pendingResume: { epoch: string | null; lastSeq: number | null } | null = null;
    const attach = () => {
      if (attached) return;
      attached = true;
      this.hub.attach(ws);
    };
    if (!gated) attach();
    const authDeadline = gated ? setTimeout(() => !attached && ws.close(4401, "authentication required"), 5_000) : null;
    // A client that says nothing still gets the current state.
    let greeted = false;
    const fallback = setTimeout(() => {
      if (attached && !greeted && ws.readyState === ws.OPEN) this.hub.sendSnapshot(ws);
      greeted = true;
    }, 1_500);
    // Token bucket: bursts up to RATE_BURST, refilled at CLIENT_MSGS_PER_SECOND. Excess messages
    // are refused (a seated player is not disconnected for a burst); sustained abuse closes the socket.
    let tokens = RATE_BURST;
    let refilledAt = Date.now();
    let refused = 0;
    ws.on("message", (data) => {
      const now = Date.now();
      tokens = Math.min(RATE_BURST, tokens + ((now - refilledAt) / 1000) * CLIENT_MSGS_PER_SECOND);
      refilledAt = now;
      if (tokens < 1) {
        if (++refused > RATE_ABUSE) {
          ws.close(1008, "rate limit");
          return;
        }
        this.direct(ws, { type: "command_result", command: "rate_limited", ok: false, error: "too many messages; slow down", actionId: null });
        return;
      }
      tokens -= 1;
      refused = Math.max(0, refused - 1);
      let parsed;
      try {
        parsed = ClientMessageSchema.safeParse(JSON.parse(String(data)));
      } catch {
        return;
      }
      if (!parsed.success) {
        this.direct(ws, { type: "command_result", command: "unknown", ok: false, error: "malformed message", actionId: null });
        return;
      }
      const msg = parsed.data;
      if (msg.type === "resume") {
        if (!attached) {
          pendingResume = { epoch: msg.epoch, lastSeq: msg.lastSeq };
          return;
        }
        greeted = true;
        clearTimeout(fallback);
        this.hub.resume(ws, msg.epoch, msg.lastSeq);
        return;
      }
      if (msg.type === "ping") return;
      if (msg.type === "auth") {
        const identity = this.players.consumeTicket(msg.ticket);
        if (!identity) {
          this.direct(ws, { type: "command_result", command: "auth", ok: false, error: "invalid or expired ticket", actionId: null });
          return;
        }
        this.playerSockets.set(ws, identity);
        if (authDeadline) clearTimeout(authDeadline);
        attach();
        this.session?.actor.setConnected(identity.userId, true);
        this.direct(ws, { type: "command_result", command: "auth", ok: true, error: null, actionId: null });
        if (pendingResume) {
          greeted = true;
          clearTimeout(fallback);
          this.hub.resume(ws, pendingResume.epoch, pendingResume.lastSeq);
          pendingResume = null;
        }
        this.pushYou(identity.userId);
        return;
      }
      if (!attached) return; // gated: nothing else before authentication
      this.playerCommand(ws, msg);
    });
    const gone = () => {
      clearTimeout(fallback);
      if (authDeadline) clearTimeout(authDeadline);
      this.hub.detach(ws);
      const identity = this.playerSockets.get(ws);
      if (!identity) return;
      this.playerSockets.delete(ws);
      this.insightsSent.delete(ws);
      // Disconnected only when this user has no other open connection (another tab).
      if (![...this.playerSockets.values()].some((p) => p.userId === identity.userId)) this.session?.actor.setConnected(identity.userId, false);
    };
    ws.on("close", gone);
    ws.on("error", gone);
  }

  /* ── Players (M4) ─────────────────────────────────────────────────────── */

  private direct(ws: WebSocket, message: ServerMessage): void {
    const parsed = ServerMessageSchema.safeParse(message);
    if (!parsed.success) {
      console.error(`player message rejected by schema (${message.type})`);
      return;
    }
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(parsed.data));
  }

  /** Send each connected player their private seat state. */
  private pushAllPlayers(): void {
    for (const userId of new Set([...this.playerSockets.values()].map((p) => p.userId))) this.pushYou(userId);
  }

  private pushYou(userId: string): void {
    const sockets = [...this.playerSockets].filter(([, p]) => p.userId === userId);
    if (sockets.length === 0) return;
    const identity = sockets[0]![1];
    const s = this.session && !this.session.finished ? this.session : null;
    const actor = s?.actor ?? null;
    const info = actor ? actor.humanSeatInfo(userId) : null;
    const seat = info?.seat ?? null;
    const turn = actor?.openTurn && seat !== null && actor.openTurn.seat === seat ? actor.openTurn : null;
    if (s && (seat !== null || (info?.pendingSeat ?? null) !== null)) this.seatedThisRun.add(userId);
    const insight = this.insightAccess(userId);
    const message: ServerMessage = {
      type: "you",
      displayName: identity.displayName,
      seat,
      pendingSeat: info?.pendingSeat ?? null,
      seatPhase: info?.phase ?? null,
      leaving: info?.leave ?? null,
      sitOutNext: info?.sitOutRequested ?? false,
      canSeat: Boolean(s && actor && actor.humanCount < (this.o.humans?.maxHumans ?? MAX_HUMANS) && seat === null && info?.pendingSeat === null),
      // Their own seat only: hole cards and legal actions of no one else.
      view: actor && seat !== null && info?.phase !== "reserved" ? projectForSeat(actor.projectionSource(), seat) : null,
      turn: turn ? { turnId: turn.turnId, deadlineAt: turn.deadlineAt, serverNow: Date.now() } : null,
      ...(insight.eligible ? { reveal: insight.allowed && actor ? this.reveal(actor) : null, revealOff: insight.reason } : {}),
    };
    for (const [ws] of sockets) {
      this.direct(ws, message);
      // Rationale and reasoning: everything from this run the socket has not had yet.
      if (insight.allowed) {
        const sent = this.insightsSent.get(ws) ?? 0;
        if (sent < this.insights.length) {
          this.direct(ws, { type: "insight", insights: this.insights.slice(sent) });
          this.insightsSent.set(ws, this.insights.length);
        }
      }
    }
  }

  /**
   * Owner insight: every seat's hole cards and each AI decision's reasoning, live.
   * Only for the owner (owner access mode), only while watching: once the owner holds or
   * requests a seat in a run, it stays off until that run ends (no peeking at opponents).
   * Spectator broadcasts and the agents' views never carry any of it.
   */
  private insightAccess(userId: string): { eligible: boolean; allowed: boolean; reason: string | null } {
    const eligible = this.o.access?.mode === "owner" && userId === "owner";
    if (!eligible) return { eligible: false, allowed: false, reason: null };
    if (this.seatedThisRun.has(userId)) return { eligible, allowed: false, reason: "Hidden: you took a seat in this game. Everything is in the review afterwards." };
    return { eligible, allowed: true, reason: null };
  }

  private reveal(actor: ArenaSession["actor"]): Reveal | null {
    const src = actor.projectionSource();
    if (!src.handId) return null;
    return { handId: src.handId, handNo: src.handNo, seats: src.seats.flatMap((x) => (x.dealtIn && x.holeCards ? [{ seat: x.seat, cards: x.holeCards }] : [])) };
  }

  private playerCommand(ws: WebSocket, msg: Exclude<ClientMessage, { type: "resume" | "ping" | "auth" }>): void {
    const identity = this.playerSockets.get(ws);
    const reply = (ok: boolean, error: string | null, actionId: string | null = null) =>
      this.direct(ws, { type: "command_result", command: msg.type, ok, error, actionId });
    if (!identity) return reply(false, "sign in to play");
    if (identity.expiresAt <= Date.now()) {
      this.direct(ws, { type: "session_ended", reason: "session expired" });
      ws.close(4401, "session expired");
      return;
    }
    const s = this.session && !this.session.finished ? this.session : null;
    if (!s) return reply(false, "no game is running");
    const actor = s.actor;
    const userId = identity.userId;
    let result: { ok: boolean; error: string | null };
    switch (msg.type) {
      case "take_seat": {
        if (actor.humanCount >= (this.o.humans?.maxHumans ?? MAX_HUMANS) && actor.seatOfUser(userId) === null && actor.pendingSeatOfUser(userId) === null) {
          result = { ok: false, error: "the human seat is taken (one human player at a time)" };
          break;
        }
        const r = actor.requestSeat(msg.seat, { kind: "human", userId, displayName: identity.displayName });
        if (r.ok) this.seatedThisRun.add(userId);
        result = r.ok ? { ok: true, error: null } : { ok: false, error: r.reason };
        break;
      }
      case "cancel_seat": {
        const r = actor.cancelSeatRequest(userId);
        result = r.ok ? { ok: true, error: null } : { ok: false, error: r.reason };
        break;
      }
      case "act": {
        const seen = this.recentActions.get(userId) ?? new Map<string, { ok: boolean; error: string | null }>();
        this.recentActions.set(userId, seen);
        const previous = seen.get(msg.actionId);
        if (previous) {
          // The same action resent (a retry after a reconnect): answer, do not apply twice.
          reply(previous.ok, previous.error, msg.actionId);
          return;
        }
        const seat = actor.seatOfUser(userId);
        if (seat === null) {
          result = { ok: false, error: "not seated" };
        } else {
          const intent: ActionIntent = msg.intent;
          const r = actor.submitAction(seat, intent, { source: "human", turnId: msg.turnId });
          result = r.ok ? { ok: true, error: null } : { ok: false, error: r.message };
        }
        seen.set(msg.actionId, result);
        if (seen.size > 200) seen.delete(seen.keys().next().value!);
        reply(result.ok, result.error, msg.actionId);
        this.pushYou(userId);
        return;
      }
      case "leave": {
        const seat = actor.seatOfUser(userId);
        if (seat === null) {
          const r = actor.cancelSeatRequest(userId);
          result = r.ok ? { ok: true, error: null } : { ok: false, error: "not seated" };
          break;
        }
        const r = actor.leave(seat, msg.mode);
        result = r.ok ? { ok: true, error: null } : { ok: false, error: r.reason };
        break;
      }
      case "sit_out": {
        const r = actor.requestSitOut(userId, msg.next);
        result = r.ok ? { ok: true, error: null } : { ok: false, error: r.reason };
        break;
      }
      case "sit_in": {
        actor.sitIn(userId);
        result = { ok: true, error: null };
        break;
      }
    }
    reply(result.ok, result.error);
    this.pushYou(userId);
  }

  /** Close every connection of a revoked session. */
  private endSession(sessionId: string, reason: string): void {
    for (const [ws, p] of this.playerSockets) {
      if (p.sessionId !== sessionId) continue;
      this.direct(ws, { type: "session_ended", reason });
      ws.close(4401, reason);
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://arena");
    const path = url.pathname;
    if (req.method === "GET" && path === "/api/health/ready") {
      const readiness = await this.paidReadiness();
      return this.json(res, readiness.ready ? 200 : 503, readiness);
    }
    if (req.method === "GET" && (path === "/api/health" || path === "/api/health/live"))
      return this.json(res, 200, {
        ok: true,
        epoch: this.hub.epoch,
        connections: this.hub.connections,
        persistence: this.o.db ? { enabled: true, recovery: this.o.recovery ?? null, run: this.session?.persistence ?? null } : { enabled: false },
        ownership: this.o.lease ? this.o.lease.state : null,
      });
    // Saved hands (public): completed hands only, public events only.
    if (req.method === "GET" && path === "/api/hands") {
      if (!this.o.db) return this.json(res, 503, { error: "persistence is not configured" });
      const limit = Number(url.searchParams.get("limit") ?? 20);
      const before = url.searchParams.get("before");
      const beforeDate = before ? new Date(before) : undefined;
      if (!Number.isFinite(limit) || (beforeDate && Number.isNaN(beforeDate.getTime()))) return this.json(res, 400, { error: "bad query" });
      return this.json(res, 200, { hands: await listHands(this.o.db, { limit, ...(beforeDate ? { before: beforeDate } : {}) }) });
    }
    if (req.method === "GET" && path.startsWith("/api/hands/")) {
      if (!this.o.db) return this.json(res, 503, { error: "persistence is not configured" });
      const id = decodeURIComponent(path.slice("/api/hands/".length));
      if (!/^[\w:.-]{1,120}$/.test(id)) return this.json(res, 400, { error: "bad hand id" });
      const detail = await handDetail(this.o.db, id);
      return detail ? this.json(res, 200, detail) : this.json(res, 404, { error: "no completed hand with that id" });
    }
    if (req.method === "GET" && path === "/api/state") {
      const s = this.session;
      // Same allow-list as the socket: parse, then send the parsed value.
      return this.json(res, 200, {
        run: s ? RunInfoSchema.parse(s.runInfo) : null,
        view: s ? SpectatorViewSchema.parse(s.spectatorView()) : null,
        status: s ? LiveStatusSchema.parse(s.statusSnapshot()) : null,
        seq: this.hub.lastSeq,
      });
    }
    if (!path.startsWith("/api/quote") && !path.startsWith("/api/control/") && !path.startsWith("/api/internal/") && !path.startsWith("/api/lineup") && !path.startsWith("/api/review"))
      return this.json(res, 404, { error: "not found" });
    if (!this.authorized(req)) return this.json(res, 403, { error: "operator token required" });

    // Player identity, for the web server only (it holds the token; browsers never reach these).
    if (req.method === "POST" && path.startsWith("/api/internal/")) {
      const body = (await readJson(req)) as { displayName?: unknown; token?: unknown } | null;
      switch (path) {
        case "/api/internal/owner-login": {
          const access = this.o.access;
          if (access?.mode !== "owner") return this.json(res, 404, { error: "owner access is not enabled" });
          const client = typeof (body as { client?: unknown } | null)?.client === "string" ? String((body as { client: string }).client).slice(0, 64) : "unknown";
          const r = await this.players.ownerLogin((body as { passphrase?: unknown } | null)?.passphrase, client, access.ownerPassphraseHash, access.ownerName);
          // Outcome only: never the passphrase, and the client address masked.
          const who = maskClient(client);
          if (!r.ok && r.reason === "locked") {
            const retryAfterSeconds = Math.ceil(r.retryAfterMs / 1000);
            console.warn(`owner login: locked out (${who}, retry in ${retryAfterSeconds}s)`);
            res.setHeader("retry-after", String(retryAfterSeconds));
            return this.json(res, 429, { error: "too many attempts", retryAfterSeconds });
          }
          if (!r.ok) {
            console.warn(`owner login: wrong passphrase (${who}, ${r.failures}/${r.limit} in 15 min)`);
            return this.json(res, 401, { error: "wrong passphrase", attemptsLeft: Math.max(0, r.limit - r.failures) });
          }
          console.log(`owner login: signed in (${who})`);
          return this.json(res, 200, { token: r.token, displayName: r.identity.displayName, expiresAt: r.identity.expiresAt });
        }
        case "/api/internal/players": {
          if (this.o.access?.mode === "owner") return this.json(res, 403, { error: "guest sign-in is disabled: this arena is owner-only" });
          const name = validDisplayName(body?.displayName);
          if (!name) return this.json(res, 400, { error: "display name: 2 to 24 letters, digits, spaces, . _ ' -" });
          const { token, identity } = await this.players.createGuest(name);
          return this.json(res, 200, { token, displayName: identity.displayName, expiresAt: identity.expiresAt });
        }
        case "/api/internal/me": {
          const identity = await this.players.resolve(body?.token);
          return identity ? this.json(res, 200, { displayName: identity.displayName, expiresAt: identity.expiresAt }) : this.json(res, 401, { error: "not signed in" });
        }
        case "/api/internal/ticket": {
          const ticket = await this.players.issueTicket(body?.token);
          return ticket ? this.json(res, 200, { ticket }) : this.json(res, 401, { error: "not signed in" });
        }
        case "/api/internal/revoke": {
          const sessionId = await this.players.revoke(body?.token);
          if (sessionId) this.endSession(sessionId, "signed out");
          return this.json(res, 200, { revoked: sessionId !== null });
        }
        default:
          return this.json(res, 404, { error: "not found" });
      }
    }

    if (req.method === "GET" && path.startsWith("/api/review")) {
      if (!this.o.db) return this.json(res, 404, { error: "reviews need persistence (no database)" });
      // Never the game in progress: no peeking at hidden cards mid-game.
      const active = this.session && !this.session.finished ? this.session.runInfo.runId : null;
      if (path === "/api/review") {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 30) || 30, 1), 100);
        return this.json(res, 200, { runs: await listReviewRuns(this.o.db, { limit, exclude: active }) });
      }
      const runId = decodeURIComponent(path.slice("/api/review/".length));
      if (!/^[a-z]+-\d{6,20}$/.test(runId)) return this.json(res, 400, { error: "invalid game id" });
      if (runId === active) return this.json(res, 409, { error: "this game is still being played; review it when it ends" });
      const review = await reviewRun(this.o.db, runId);
      return review ? this.json(res, 200, review) : this.json(res, 404, { error: "no finished hands for this game" });
    }
    if (path === "/api/lineup" || path === "/api/lineup/catalog" || path === "/api/lineup/evaluate") {
      const active = Boolean(this.session && !this.session.finished);
      if (req.method === "GET" && path === "/api/lineup") return this.json(res, 200, await this.lineups.state(active));
      if (req.method === "POST" && path === "/api/lineup/catalog") {
        await this.lineups.refreshCatalog(true);
        return this.json(res, 200, await this.lineups.state(active));
      }
      if (req.method === "POST" && path === "/api/lineup/evaluate") {
        const body = (await readJson(req)) as { settings?: unknown } | null;
        return this.json(res, 200, this.lineups.evaluate(body?.settings));
      }
      if (req.method === "POST" && path === "/api/lineup") {
        const body = (await readJson(req)) as { settings?: unknown } | null;
        const r = await this.lineups.save(body?.settings);
        if (!r.ok) return this.json(res, r.status, { error: r.error, ...(r.evaluation ? { evaluation: r.evaluation } : {}) });
        return this.json(res, 200, { ...r.state, runActive: active });
      }
      return this.json(res, 405, { error: "method not allowed" });
    }

    if (req.method === "GET" && path === "/api/quote") {
      const hands = Number(url.searchParams.get("hands"));
      const maxUsd = Number(url.searchParams.get("maxUsd"));
      if (!(Number.isInteger(hands) && hands >= 1 && hands <= LIMITS.maxHands)) return this.json(res, 400, { error: `hands must be 1 to ${LIMITS.maxHands}` });
      if (!(maxUsd > 0 && maxUsd <= LIMITS.budgetUsd)) return this.json(res, 400, { error: `maxUsd must be above 0 and at most ${LIMITS.budgetUsd}` });
      return this.json(res, 200, await this.quote(hands, maxUsd));
    }
    if (req.method !== "POST") return this.json(res, 405, { error: "method not allowed" });
    const action = path.slice("/api/control/".length);
    if (action === "probe") {
      const body = await readJson(req);
      return this.exclusiveControl(res, () => this.probe(res, body));
    }
    if (action === "start") {
      const body = await readJson(req);
      const parsed = StartRequestSchema.safeParse(body);
      if (!parsed.success) {
        const live = typeof body === "object" && body !== null && (body as { mode?: unknown }).mode === "live";
        return this.json(res, 400, {
          error: live ? `A live run needs hands, maxUsd, a quoteId and the confirmation "${LIVE_CONFIRMATION_PHRASE}"` : "invalid start request",
        });
      }
      return this.exclusiveControl(res, () => this.start(res, parsed.data));
    }
    const s = this.session;
    if (!s || s.finished) return this.json(res, 409, { error: "no active run" });
    const result = action === "pause" ? s.pauseAfterHand() : action === "resume" ? s.resume() : action === "stop" ? s.stopAfterHand() : null;
    if (!result) return this.json(res, 404, { error: "unknown control" });
    return result.ok ? this.json(res, 200, { run: s.runInfo }) : this.json(res, 409, { error: result.reason });
  }

  private async quote(hands: number, maxUsd: number): Promise<Quote> {
    const now = Date.now();
    for (const [id, q] of this.quotes) if (q.expiresAt < now) this.quotes.delete(id);
    const resolved = this.lineups.resolve();
    const lineup = this.lineups.frozen();
    const evaluation = this.lineups.evaluate();
    const quoteId = randomUUID();
    const expiresAt = now + QUOTE_TTL_MS;
    this.quotes.set(quoteId, { hands, maxUsd, expiresAt, lineupHash: lineup.hash });
    let ledger = this.ledger().snapshot();
    if (this.o.db) { try { ledger = await PostgresBudget.accountSnapshot(this.o.db); } catch { /* Preview only; live starts fail closed. */ } }
    const estimate = runEstimate(lineup.seats, hands, lineup.maxPerDecisionUsd);
    const capGuide = capGuidance(lineup.seats, lineup.maxPerDecisionUsd, hands, ledger.remainingUsd);
    return {
      quoteId,
      hands,
      maxUsd,
      expiresAt,
      keyConfigured: Boolean(this.o.apiKey()),
      estimate: { typicalUsd: round(estimate.typicalUsd), worstCaseUsd: round(estimate.worstCaseUsd), perDecisionCapUsd: lineup.maxPerDecisionUsd },
      ledger: { spentUsd: round(ledger.spentUsd), totalUsd: ledger.totalUsd, remainingUsd: round(ledger.remainingUsd) },
      capGuide,
      lineup: { hash: lineup.hash, preset: lineup.settings.preset, decisionTimeoutMs: lineup.decisionTimeoutMs, seats: evaluation.seats },
      liveReady: resolved.lineup !== null && resolved.liveReady,
      issues: resolved.issues.map((i) => (i.seat === null ? i.message : `Seat ${i.seat + 1}: ${i.message}`)),
      notice:
        "Live runs call the six OpenRouter models in this lineup and are billed to your key. The session cap stops new requests; application-side budgeting cannot guarantee an exact provider billing ceiling.",
    };
  }

  private async paidReadiness(): Promise<{ ready: boolean; reason: string | null }> {
    if (this.closing) return { ready: false, reason: "arena is shutting down" };
    if (!this.o.db || !this.o.lease) return { ready: false, reason: "paid sessions require persistence and ownership" };
    if (this.session && !this.session.reliable) return { ready: false, reason: "a recording or accounting failure requires recovery" };
    try {
      await this.o.lease.assertOwner();
      await PostgresBudget.accountSnapshot(this.o.db);
      return { ready: true, reason: null };
    } catch { return { ready: false, reason: "persistence, ownership or initialized accounting unavailable" }; }
  }

  /** Recovery report after (re)acquiring ownership. */
  setRecovery(recovery: { voidedHands: number; closedSessions: number }): void {
    this.o.recovery = recovery;
  }

  /** The lease was lost (another server owns the table now): stop at once, write nothing more. */
  ownershipLost(): void {
    const s = this.session;
    if (s && !s.finished) void s.halt("ownership lost: another arena server owns this table");
  }

  private async start(res: ServerResponse, request: StartRequest): Promise<void> {
    if (this.o.lease && !this.o.lease.isOwner) return this.json(res, 409, { error: "this arena server is on standby: another server owns the table" });
    if (this.session && !this.session.finished) return this.json(res, 409, { error: "a run is already active; stop it first" });
    let apiKey: string | undefined;
    let maxUsd: number;
    // The lineup is frozen here: later edits apply to the next run only.
    const lineup = this.lineups.frozen();
    if (request.mode === "live") {
      const quote = this.quotes.get(request.quoteId);
      if (!quote || quote.expiresAt < Date.now()) return this.json(res, 409, { error: "the quote is missing or expired; request a new one" });
      if (quote.hands !== request.hands || quote.maxUsd !== request.maxUsd) return this.json(res, 409, { error: "the settings differ from the quote; request a new one" });
      if (quote.lineupHash !== lineup.hash) return this.json(res, 409, { error: "the AI lineup changed since the quote; request a new one" });
      if (!this.lineups.resolve().liveReady) return this.json(res, 409, { error: "this lineup cannot be played live (see the Models screen)" });
      this.quotes.delete(request.quoteId); // single use
      apiKey = this.o.apiKey();
      if (!apiKey) return this.json(res, 409, { error: "OPENROUTER_API_KEY is not configured on the arena server" });
      const guide = capGuidance(lineup.seats, lineup.maxPerDecisionUsd, request.hands, LIMITS.budgetUsd);
      if (request.maxUsd < guide.minimumUsd) {
        return this.json(res, 409, {
          error: `a $${request.maxUsd} cap would end this game during the first hand: each request first reserves its worst case (up to $${guide.largestRequestUsd.toFixed(4)} for ${guide.largestRequestModel}). Use at least $${guide.minimumUsd} (suggested $${guide.suggestedUsd} for ${request.hands} hands).`,
        });
      }
      const readiness = await this.paidReadiness();
      if (!readiness.ready) return this.json(res, 503, { error: readiness.reason });
      const remaining = (await PostgresBudget.accountSnapshot(this.o.db!)).remainingUsd;
      if (request.maxUsd > remaining) return this.json(res, 409, { error: `the cap exceeds the ledger's remaining $${remaining.toFixed(4)}` });
      maxUsd = request.maxUsd;
    } else {
      maxUsd = LIMITS.budgetUsd; // practice costs nothing; the cap only bounds the mock's accounting
    }
    const runId = `${request.mode}-${Date.now()}`;
    const pacing = this.o.pacing ?? { minThinkDisplayMs: 900, interHandMs: 4_000, practiceLatencyMs: 350 };
    this.hub.resetRunHistory();
    this.insights = [];
    this.insightsSent.clear();
    this.seatedThisRun.clear();
    const session = await ArenaSession.create(
      {
        runId,
        mode: request.mode,
        hands: request.hands,
        sessionCapUsd: maxUsd,
        lineup,
        ledgerPath: this.o.ledgerPath,
        ...(apiKey ? { apiKey } : {}),
        ...(this.o.statusDir ? { statusDir: this.o.statusDir } : {}),
        minThinkDisplayMs: pacing.minThinkDisplayMs,
        interHandMs: pacing.interHandMs,
        practiceLatencyMs: pacing.practiceLatencyMs,
        ...(this.o.db ? { db: this.o.db } : {}),
        ...(this.o.lease ? { lease: this.o.lease } : {}),
        ...(this.o.humans ? { humanActionMs: this.o.humans.actionMs, disconnectGraceMs: this.o.humans.disconnectGraceMs } : {}),
      },
      {
        event: (env, view) => this.hub.publish({ type: "event", runId, event: env.event as never, view }),
        decision: (decision) => this.hub.publish({ type: "decision", runId, decision }),
        status: (status) => this.hub.publish({ type: "status", runId, status }),
        run: (run) => {
          this.hub.publish({ type: "run", run });
          this.pushAllPlayers();
        },
        handResult: (result) => this.hub.publish({ type: "hand_result", runId, result }),
        transition: () => this.pushAllPlayers(),
        insight: (insight) => {
          this.insights.push(insight); // at most ~11 per hand, 100 hands per run
          this.pushAllPlayers();
        },
      },
    );
    if (this.closing || (this.o.lease && !this.o.lease.isOwner)) {
      await session.halt("ownership lost during initialization");
      return this.json(res, 503, { error: "ownership lost during initialization" });
    }
    this.session = session;
    this.started[request.mode]++;
    session.start();
    this.pushAllPlayers();
    this.json(res, 200, { run: session.runInfo });
  }

  private async exclusiveControl(res: ServerResponse, work: () => Promise<void>): Promise<void> {
    if (this.closing) return this.json(res, 503, { error: "arena is shutting down" });
    if (this.controlBusy) return this.json(res, 409, { error: "a start or model check is already in progress" });
    this.controlBusy = true;
    try { await work(); } finally { this.controlBusy = false; }
  }

  /** One decision from one model on a sample hand: does it return a legal action? Practice uses the mock. */
  private async probe(res: ServerResponse, body: unknown): Promise<void> {
    const b = (body ?? {}) as { mode?: unknown; seat?: unknown; confirmation?: unknown };
    const mode = b.mode === "live" ? "live" : b.mode === "practice" ? "practice" : null;
    const seat = typeof b.seat === "number" && Number.isInteger(b.seat) && b.seat >= 0 && b.seat < 6 ? b.seat : null;
    if (!mode || seat === null) return this.json(res, 400, { error: "probe needs mode (practice or live) and seat (0-5)" });
    if (this.session && !this.session.finished) return this.json(res, 409, { error: "a run is active; check models between runs" });
    const resolved = this.lineups.resolve();
    if (!resolved.lineup) return this.json(res, 409, { error: "the saved lineup is invalid" });
    let apiKey: string | undefined;
    if (mode === "live") {
      if (b.confirmation !== PROBE_CONFIRMATION_PHRASE) return this.json(res, 400, { error: `a live model check needs the confirmation "${PROBE_CONFIRMATION_PHRASE}"` });
      apiKey = this.o.apiKey();
      if (!apiKey) return this.json(res, 409, { error: "OPENROUTER_API_KEY is not configured on the arena server" });
      const issue = resolved.issues.find((i) => i.seat === seat && i.level === "warning" && /practice only/.test(i.message));
      if (issue) return this.json(res, 409, { error: issue.message });
      const readiness = await this.paidReadiness();
      if (!readiness.ready) return this.json(res, 503, { error: readiness.reason });
    }
    const result = await probeModel({
      model: resolved.lineup.seats[seat]!,
      mode,
      ...(apiKey ? { apiKey } : {}),
      ledgerPath: this.o.ledgerPath,
      db: this.o.db,
      lease: this.o.lease,
      maxPerDecisionUsd: resolved.lineup.maxPerDecisionUsd,
      timeoutMs: resolved.lineup.decisionTimeoutMs,
      seats: resolved.lineup.seats,
    });
    if (mode === "live") this.started.probes++;
    return this.json(res, 200, result);
  }

  private ledger(): BudgetManager {
    return new BudgetManager({ totalUsd: LIMITS.budgetUsd, maxPerDecisionUsd: LIMITS.maxPerDecisionUsd, ledgerPath: this.o.ledgerPath });
  }

  private authorized(req: IncomingMessage): boolean {
    const token = this.o.operatorToken;
    const header = req.headers.authorization;
    if (!token || !header?.startsWith("Bearer ")) return false;
    const given = Buffer.from(header.slice("Bearer ".length));
    const expected = Buffer.from(token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  }
}

/**
 * Session cap guidance for a lineup. A request is sent only if its worst case still fits
 * the session cap, so the cap must leave room for the priciest seat's worst-case request
 * on top of what the game spends: minimum = one typical hand + that request; suggested =
 * the typical cost of all hands with a 25% margin + that request (whole cents, at most
 * the ledger's remainder).
 */
export function capGuidance(seats: Parameters<typeof estimates>[0], maxPerDecisionUsd: number, hands: number, remainingUsd: number) {
  const rows = estimates(seats, maxPerDecisionUsd);
  const largest = rows.reduce((a, r) => (r.perRequest > a.perRequest ? r : a));
  const largestRequestUsd = Math.min(largest.perRequest, maxPerDecisionUsd);
  const typicalPerHand = (rows.reduce((a, r) => a + r.typical, 0) / rows.length) * DECISIONS_PER_HAND;
  const cents = (usd: number) => Math.ceil(usd * 100) / 100;
  const minimumUsd = cents(typicalPerHand + largestRequestUsd);
  const suggestedUsd = Math.min(cents(typicalPerHand * hands * 1.25 + largestRequestUsd), Math.floor(remainingUsd * 100) / 100);
  return { minimumUsd, suggestedUsd: Math.max(suggestedUsd, minimumUsd), largestRequestUsd: round(largestRequestUsd), largestRequestModel: largest.model.label };
}

function round(usd: number): number {
  return Math.round(usd * 1e6) / 1e6;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
  } catch {
    return null;
  }
}

/** An IPv4 address with its last part hidden (or the first half of anything else), for logs. */
export function maskClient(client: string): string {
  const v4 = /^(\d+\.\d+\.\d+)\.\d+$/.exec(client);
  if (v4) return `${v4[1]}.x`;
  return client.length > 8 ? `${client.slice(0, Math.ceil(client.length / 2))}…` : "unknown";
}
