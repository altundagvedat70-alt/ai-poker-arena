import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { BudgetManager, type ModelRegistry } from "@arena/ai";
import type { ArenaDb } from "@arena/db";
import {
  ClientMessageSchema,
  LIVE_CONFIRMATION_PHRASE,
  LiveStatusSchema,
  RunInfoSchema,
  SpectatorViewSchema,
  StartRequestSchema,
  type Quote,
  type StartRequest,
} from "@arena/protocol";
import { LIMITS, runEstimate } from "../runs/shared";
import { ArenaSession } from "./ArenaSession";
import { handDetail, listHands } from "./history";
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
}

const QUOTE_TTL_MS = 5 * 60_000;
const MAX_BODY = 4_096;
const CLIENT_MSGS_PER_SECOND = 20;

export class ArenaServer {
  readonly hub: SpectatorHub;
  private session: ArenaSession | null = null;
  private readonly quotes = new Map<string, { hands: number; maxUsd: number; expiresAt: number }>();
  private http: Server | null = null;
  private wss: WebSocketServer | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  /** Sessions started, by mode (tests assert nothing billable starts unasked). */
  readonly started = { practice: 0, live: 0 };

  constructor(private readonly o: ArenaServerOptions) {
    this.hub = new SpectatorHub({
      run: () => this.session?.runInfo ?? null,
      view: () => this.session?.spectatorView() ?? null,
      status: () => this.session?.statusSnapshot() ?? null,
    });
  }

  get currentSession(): ArenaSession | null {
    return this.session;
  }

  async listen(port: number, host = "127.0.0.1"): Promise<{ port: number }> {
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
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.session && !this.session.finished) {
      this.session.stopAfterHand();
      // Do not wait for a hand that may take long: stop the table now.
      await Promise.race([this.session.done, new Promise((r) => setTimeout(r, 2_000))]);
    }
    for (const ws of this.wss?.clients ?? []) ws.terminate();
    this.wss?.close();
    await new Promise<void>((resolve) => (this.http ? this.http.close(() => resolve()) : resolve()));
  }

  private onSpectator(ws: WebSocket): void {
    const alive = ws as WebSocket & { isAlive?: boolean };
    alive.isAlive = true;
    ws.on("pong", () => (alive.isAlive = true));
    this.hub.attach(ws);
    // A client that says nothing still gets the current state.
    let greeted = false;
    const fallback = setTimeout(() => {
      if (!greeted && ws.readyState === ws.OPEN) this.hub.sendSnapshot(ws);
      greeted = true;
    }, 1_500);
    let windowStart = Date.now();
    let count = 0;
    ws.on("message", (data) => {
      const now = Date.now();
      if (now - windowStart > 1_000) {
        windowStart = now;
        count = 0;
      }
      if (++count > CLIENT_MSGS_PER_SECOND) {
        ws.close(1008, "rate limit");
        return;
      }
      let parsed;
      try {
        parsed = ClientMessageSchema.safeParse(JSON.parse(String(data)));
      } catch {
        return;
      }
      if (!parsed.success) return;
      if (parsed.data.type === "resume") {
        greeted = true;
        clearTimeout(fallback);
        this.hub.resume(ws, parsed.data.epoch, parsed.data.lastSeq);
      }
    });
    ws.on("close", () => {
      clearTimeout(fallback);
      this.hub.detach(ws);
    });
    ws.on("error", () => this.hub.detach(ws));
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://arena");
    const path = url.pathname;
    if (req.method === "GET" && path === "/api/health")
      return this.json(res, 200, {
        ok: true,
        epoch: this.hub.epoch,
        connections: this.hub.connections,
        persistence: this.o.db ? { enabled: true, recovery: this.o.recovery ?? null, run: this.session?.persistence ?? null } : { enabled: false },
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
    if (!path.startsWith("/api/quote") && !path.startsWith("/api/control/")) return this.json(res, 404, { error: "not found" });
    if (!this.authorized(req)) return this.json(res, 403, { error: "operator token required" });

    if (req.method === "GET" && path === "/api/quote") {
      const hands = Number(url.searchParams.get("hands"));
      const maxUsd = Number(url.searchParams.get("maxUsd"));
      if (!(Number.isInteger(hands) && hands >= 1 && hands <= LIMITS.maxHands)) return this.json(res, 400, { error: `hands must be 1 to ${LIMITS.maxHands}` });
      if (!(maxUsd > 0 && maxUsd <= LIMITS.budgetUsd)) return this.json(res, 400, { error: `maxUsd must be above 0 and at most ${LIMITS.budgetUsd}` });
      return this.json(res, 200, this.quote(hands, maxUsd));
    }
    if (req.method !== "POST") return this.json(res, 405, { error: "method not allowed" });
    const action = path.slice("/api/control/".length);
    if (action === "start") {
      const body = await readJson(req);
      const parsed = StartRequestSchema.safeParse(body);
      if (!parsed.success) {
        const live = typeof body === "object" && body !== null && (body as { mode?: unknown }).mode === "live";
        return this.json(res, 400, {
          error: live ? `A live run needs hands, maxUsd, a quoteId and the confirmation "${LIVE_CONFIRMATION_PHRASE}"` : "invalid start request",
        });
      }
      return this.start(res, parsed.data);
    }
    const s = this.session;
    if (!s || s.finished) return this.json(res, 409, { error: "no active run" });
    const result = action === "pause" ? s.pauseAfterHand() : action === "resume" ? s.resume() : action === "stop" ? s.stopAfterHand() : null;
    if (!result) return this.json(res, 404, { error: "unknown control" });
    return result.ok ? this.json(res, 200, { run: s.runInfo }) : this.json(res, 409, { error: result.reason });
  }

  private quote(hands: number, maxUsd: number): Quote {
    const now = Date.now();
    for (const [id, q] of this.quotes) if (q.expiresAt < now) this.quotes.delete(id);
    const quoteId = randomUUID();
    const expiresAt = now + QUOTE_TTL_MS;
    this.quotes.set(quoteId, { hands, maxUsd, expiresAt });
    const ledger = this.ledger().snapshot();
    const estimate = runEstimate(this.o.registry, hands);
    return {
      quoteId,
      hands,
      maxUsd,
      expiresAt,
      keyConfigured: Boolean(this.o.apiKey()),
      estimate: { typicalUsd: round(estimate.typicalUsd), worstCaseUsd: round(estimate.worstCaseUsd), perDecisionCapUsd: LIMITS.maxPerDecisionUsd },
      ledger: { spentUsd: round(ledger.spentUsd), totalUsd: ledger.totalUsd, remainingUsd: round(ledger.remainingUsd) },
      notice:
        "Live runs call six OpenRouter models and are billed to your key. The session cap stops new requests; application-side budgeting cannot guarantee an exact provider billing ceiling.",
    };
  }

  private async start(res: ServerResponse, request: StartRequest): Promise<void> {
    if (this.session && !this.session.finished) return this.json(res, 409, { error: "a run is already active; stop it first" });
    let apiKey: string | undefined;
    let maxUsd: number;
    if (request.mode === "live") {
      const quote = this.quotes.get(request.quoteId);
      if (!quote || quote.expiresAt < Date.now()) return this.json(res, 409, { error: "the quote is missing or expired; request a new one" });
      if (quote.hands !== request.hands || quote.maxUsd !== request.maxUsd) return this.json(res, 409, { error: "the settings differ from the quote; request a new one" });
      this.quotes.delete(request.quoteId); // single use
      apiKey = this.o.apiKey();
      if (!apiKey) return this.json(res, 409, { error: "OPENROUTER_API_KEY is not configured on the arena server" });
      const remaining = this.ledger().snapshot().remainingUsd;
      if (request.maxUsd > remaining) return this.json(res, 409, { error: `the cap exceeds the ledger's remaining $${remaining.toFixed(4)}` });
      maxUsd = request.maxUsd;
    } else {
      maxUsd = LIMITS.budgetUsd; // practice costs nothing; the cap only bounds the mock's accounting
    }
    const runId = `${request.mode}-${Date.now()}`;
    const pacing = this.o.pacing ?? { minThinkDisplayMs: 900, interHandMs: 4_000, practiceLatencyMs: 350 };
    this.hub.resetRunHistory();
    const session = await ArenaSession.create(
      {
        runId,
        mode: request.mode,
        hands: request.hands,
        sessionCapUsd: maxUsd,
        registry: this.o.registry,
        ledgerPath: this.o.ledgerPath,
        ...(apiKey ? { apiKey } : {}),
        ...(this.o.statusDir ? { statusDir: this.o.statusDir } : {}),
        minThinkDisplayMs: pacing.minThinkDisplayMs,
        interHandMs: pacing.interHandMs,
        practiceLatencyMs: pacing.practiceLatencyMs,
        ...(this.o.db ? { db: this.o.db } : {}),
      },
      {
        event: (env, view) => this.hub.publish({ type: "event", runId, event: env.event as never, view }),
        decision: (decision) => this.hub.publish({ type: "decision", runId, decision }),
        status: (status) => this.hub.publish({ type: "status", runId, status }),
        run: (run) => this.hub.publish({ type: "run", run }),
        handResult: (result) => this.hub.publish({ type: "hand_result", runId, result }),
      },
    );
    this.session = session;
    this.started[request.mode]++;
    session.start();
    this.json(res, 200, { run: session.runInfo });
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
