import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { AgentTelemetry, BudgetManager, ModelRegistry, OpenRouterClient, lineupFromPreset, resolveLineup, type CatalogEntry } from "@arena/ai";
import { capGuidance } from "../src/server/ArenaServer";
import { estimatePromptSize, estimates } from "../src/runs/shared";
import { buildRoster } from "../src/agents/roster";
import { createTestDatabase, testDatabaseAvailable } from "@arena/db/testing";
import { ModelsStateSchema, ServerMessageSchema, type ModelsState, type Quote, type ServerMessage } from "@arena/protocol";
import { ArenaServer, type ArenaServerOptions } from "../src/server/ArenaServer";
import { PROBE_CONFIRMATION_PHRASE } from "../src/server/probe";

/*
 * Configurable AI opponents: the owner's lineup is stored server-side, frozen
 * into each run, bound to live quotes, and every seat stays claimable by a
 * human. Practice only (mock provider); nothing billable is ever sent.
 */

const ROOT = join(import.meta.dirname, "../../..");
const registry = ModelRegistry.fromJson(JSON.parse(readFileSync(join(ROOT, "config/models.json"), "utf8")));
const TOKEN = "lineup-test-token-0123456789abcdef";
const ORIGIN = "http://127.0.0.1:3000";
const dbAvailable = await testDatabaseAvailable();

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean | Promise<boolean>, ms = 30_000, step = 10): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, step));
  }
}

async function startArena(opts: Partial<ArenaServerOptions> & { dir?: string; key?: string } = {}) {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "arena-"));
  const server = new ArenaServer({
    registry,
    ledgerPath: join(dir, "ledger.json"),
    apiKey: () => opts.key,
    operatorToken: TOKEN,
    allowedOrigins: [ORIGIN],
    pacing: { minThinkDisplayMs: 0, interHandMs: 20, practiceLatencyMs: 2 },
    humans: { maxHumans: 1, actionMs: 4_000, disconnectGraceMs: 60_000 },
    ...opts,
  });
  const { port } = await server.listen(0);
  const base = `http://127.0.0.1:${port}`;
  cleanups.push(() => server.close());
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}` }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const state = async () => ModelsStateSchema.parse((await call("GET", "/api/lineup")).body);
  const save = (settings: unknown) => call("POST", "/api/lineup", { settings });
  return { server, port, dir, call, state, save };
}

const frontier = () => lineupFromPreset(registry, "frontier");

describe("AI lineup: settings", () => {
  it("starts with the Budget preset; lists every model with prices, efforts and a latency note; refuses non-owners", async () => {
    const a = await startArena();
    const s: ModelsState = await a.state();
    expect(s.settings).toEqual(lineupFromPreset(registry, "budget"));
    expect(s.presets.map((p) => p.name)).toEqual(["budget", "balanced", "frontier"]);
    expect(s.evaluation).toMatchObject({ liveReady: true, issues: [] });
    expect(s.evaluation.seats).toHaveLength(6);
    const fable = s.models.find((m) => m.id === "anthropic/claude-fable-5.1")!;
    expect(fable).toMatchObject({ tier: "frontier", pricePerMTok: { input: 10, output: 50 }, reasoning: { mandatory: true, efforts: ["max", "xhigh", "high", "medium", "low"] } });
    expect(fable.latencyNote).toMatch(/Always reasons/);
    expect(fable.availability.status).toBe("unchecked"); // no catalog fetch in tests
    // Operator token required (the web server adds it for the signed-in owner only).
    expect((await fetch(`http://127.0.0.1:${a.port}/api/lineup`)).status).toBe(403);
  });

  it("saves a lineup that persists across a restart (file store) and refuses invalid ones unchanged", async () => {
    const a = await startArena();
    const settings = frontier();
    settings.seats[3] = { modelId: "anthropic/claude-opus-5.5", effort: "medium", maxTokens: 3000 };
    settings.preset = null;
    expect((await a.save(settings)).status).toBe(200);
    // Invalid: an effort the model does not support, a timeout out of range, an unknown model.
    expect((await a.save({ ...settings, seats: settings.seats.map((s, i) => (i === 0 ? { modelId: "anthropic/claude-opus-5.5", effort: "none" } : s)) })).status).toBe(400);
    expect((await a.save({ ...settings, decisionTimeoutMs: 1_000 })).status).toBe(400);
    expect((await a.save({ ...settings, seats: settings.seats.map((s, i) => (i === 0 ? { modelId: "x/not-real" } : s)) })).status).toBe(400);
    expect((await a.save({ ...settings, extra: true })).status).toBe(400);
    expect((await a.state()).settings).toEqual(settings);
    await a.server.close();
    const b = await startArena({ dir: a.dir });
    expect((await b.state()).settings).toEqual(settings);
  });

  it.skipIf(!dbAvailable)("persists in Postgres, per table key", async () => {
    const dbh = await createTestDatabase();
    cleanups.push(() => dbh.drop());
    const a = await startArena({ db: dbh.db, tableKey: "t-one" });
    expect((await a.save(frontier())).status).toBe(200);
    await a.server.close();
    const b = await startArena({ db: dbh.db, tableKey: "t-one" });
    expect((await b.state()).settings).toEqual(frontier());
    const other = await startArena({ db: dbh.db, tableKey: "t-two" });
    expect((await other.state()).settings.preset).toBe("budget");
  });

  it("checks the public catalog: unavailable models block live play, not practice", async () => {
    const catalog: CatalogEntry[] = registry.models
      .filter((m) => m.id !== "openai/gpt-6-astra")
      .map((m) => ({
        id: m.id,
        supported_parameters: ["response_format", "structured_outputs", "max_tokens", "reasoning"],
        pricing: { prompt: String(m.pricing.prompt), completion: String(m.pricing.completion) },
      }));
    let fetches = 0;
    const a = await startArena({ fetchCatalog: async () => (fetches++, catalog), key: "sk-or-v1-test-not-used" });
    expect((await a.save(frontier())).status).toBe(200);
    const s = await a.state();
    expect(s.models.find((m) => m.id === "openai/gpt-6-astra")!.availability).toEqual({ status: "missing", detail: "not in the OpenRouter catalog" });
    expect(s.models.find((m) => m.id === "anthropic/claude-opus-5.5")!.availability.status).toBe("available");
    expect(s.evaluation.liveReady).toBe(false);
    expect(s.catalog.checkedAt).not.toBeNull();
    expect(fetches).toBe(1); // cached
    const q = (await a.call("GET", "/api/quote?hands=2&maxUsd=0.5")).body as unknown as Quote;
    expect(q.liveReady).toBe(false);
    expect(q.issues!.join(" ")).toMatch(/GPT-6 Astra: not in the OpenRouter catalog; practice only/);
    const live = await a.call("POST", "/api/control/start", { mode: "live", hands: 2, maxUsd: 0.5, quoteId: q.quoteId, confirmation: "START LIVE SESSION" });
    expect(live).toMatchObject({ status: 409, body: { error: "this lineup cannot be played live (see the Models screen)" } });
    expect(a.server.started.live).toBe(0);
    expect((await a.call("POST", "/api/control/start", { mode: "practice", hands: 1 })).status).toBe(200);
  });
});

describe("AI lineup: runs", () => {
  it("binds a live quote to the lineup: a change after the quote refuses the start", async () => {
    const a = await startArena({ key: "sk-or-v1-test-not-used" });
    const q = (await a.call("GET", "/api/quote?hands=2&maxUsd=0.5")).body as unknown as Quote;
    expect(q.lineup).toMatchObject({ preset: "budget", decisionTimeoutMs: 30_000 });
    expect(q.lineup!.seats.map((s) => s.modelId)).toEqual(registry.defaultSeats().map((m) => m.id));
    expect(q.estimate.perDecisionCapUsd).toBe(0.02);
    expect((await a.save(frontier())).status).toBe(200);
    const r = await a.call("POST", "/api/control/start", { mode: "live", hands: 2, maxUsd: 0.5, quoteId: q.quoteId, confirmation: "START LIVE SESSION" });
    expect(r).toMatchObject({ status: 409, body: { error: "the AI lineup changed since the quote; request a new one" } });
    expect(a.server.started.live).toBe(0);
    // A new quote reflects the frontier lineup and its higher estimate.
    const q2 = (await a.call("GET", "/api/quote?hands=2&maxUsd=0.5")).body as unknown as Quote;
    expect(q2.lineup!.preset).toBe("frontier");
    expect(q2.estimate.perDecisionCapUsd).toBe(0.15);
    expect(q2.estimate.typicalUsd).toBeGreaterThan(q.estimate.typicalUsd * 10);
  });

  it("plays a frontier lineup in practice with legal actions from every seat; the lineup is frozen at start", async () => {
    const a = await startArena();
    const settings = frontier();
    settings.seats[5] = { modelId: "anthropic/claude-opus-5.5", effort: "low" }; // the same model on two seats
    settings.preset = null;
    expect((await a.save(settings)).status).toBe(200);
    expect((await a.call("POST", "/api/control/start", { mode: "practice", hands: 4 })).status).toBe(200);
    const session = a.server.currentSession!;
    const run = session.runInfo;
    expect(run.roster.map((r) => r.modelId)).toEqual(settings.seats.map((s) => s.modelId));
    expect(run.roster[1]).toMatchObject({ label: "Claude Fable 5.1", reasoning: "effort low", maxTokens: 1024 });
    expect(run.lineup).toMatchObject({ preset: null, decisionTimeoutMs: 60_000, maxPerDecisionUsd: 0.15 });
    // Per-seat agents, even for one model on two seats.
    await until(() => session.actor.projectionSource().status === "hand_in_progress");
    const seated = session.actor.projectionSource().seats.map((s) => s.occupant);
    expect(seated[0]).toMatchObject({ modelId: "anthropic/claude-opus-5.5" });
    expect(seated[5]).toMatchObject({ modelId: "anthropic/claude-opus-5.5" });
    // Edit during the run: this run keeps its lineup.
    expect((await a.save(lineupFromPreset(registry, "budget"))).status).toBe(200);
    await until(() => session.finished, 60_000);
    expect(session.runInfo.roster.map((r) => r.modelId)).toEqual(settings.seats.map((s) => s.modelId));
    // Every seat's model answered with legal actions (the mock plays legally for any model ID): no fallbacks.
    const { decisions } = session.statusSnapshot();
    expect(decisions.total).toBeGreaterThan(0);
    expect(decisions.fallbacks).toBe(0);
    expect(Object.keys(decisions.byModel).length).toBe(5); // six seats, five distinct models
    for (const m of Object.values(decisions.byModel)) expect(m.fallbacks).toBe(0);
    expect(session.info.leaks).toEqual([]);
    expect(session.actor.chipAudit().balanced).toBe(true);
    // The next run uses the saved lineup.
    expect((await a.call("POST", "/api/control/start", { mode: "practice", hands: 1 })).status).toBe(200);
    expect(a.server.currentSession!.runInfo.roster.map((r) => r.modelId)).toEqual(registry.defaultSeats().map((m) => m.id));
    expect(a.server.started).toEqual({ practice: 2, live: 0, probes: 0 });
  }, 90_000);

  it("a human can take over a lineup seat and the lineup's model refills it", async () => {
    const a = await startArena();
    expect((await a.save(frontier())).status).toBe(200);
    expect((await a.call("POST", "/api/control/start", { mode: "practice", hands: 30 })).status).toBe(200);
    const actor = () => a.server.currentSession!.actor;
    const signed = await a.call("POST", "/api/internal/players", { displayName: "Owner" });
    const ticket = (await a.call("POST", "/api/internal/ticket", { token: signed.body.token })).body.ticket as string;
    const messages: ServerMessage[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${a.port}/live`, { headers: { origin: ORIGIN } });
    cleanups.push(() => ws.close());
    ws.on("message", (d) => messages.push(ServerMessageSchema.parse(JSON.parse(String(d)))));
    await new Promise<void>((r) => ws.once("open", () => r()));
    ws.send(JSON.stringify({ type: "auth", ticket }));
    ws.send(JSON.stringify({ type: "resume", epoch: null, lastSeq: null }));
    const you = () => messages.filter((m): m is Extract<ServerMessage, { type: "you" }> => m.type === "you").at(-1);
    await until(() => you() !== undefined);
    ws.send(JSON.stringify({ type: "take_seat", seat: 1 }));
    const answered = new Set<string>();
    const tick = setInterval(() => {
      const y = you();
      if (!y?.turn || answered.has(y.turn.turnId) || !y.view?.you.legal) return;
      answered.add(y.turn.turnId);
      ws.send(JSON.stringify({ type: "act", turnId: y.turn.turnId, actionId: `a-${y.turn.turnId}`, intent: y.view.you.legal.canCheck ? { kind: "check" } : { kind: "fold" } }));
    }, 5);
    cleanups.push(() => clearInterval(tick));
    await until(() => you()?.seat === 1, 60_000);
    expect(actor().projectionSource().seats[1]!.occupant).toMatchObject({ kind: "human" });
    ws.send(JSON.stringify({ type: "leave", mode: "now" }));
    await until(() => actor().projectionSource().seats[1]!.occupant?.kind === "ai", 60_000);
    expect(actor().projectionSource().seats[1]!.occupant).toMatchObject({ kind: "ai", modelId: "anthropic/claude-fable-5.1" });
  }, 120_000);
});

describe("session cap guidance (production 2026-10-18: Frontier games ended in hand 1 at a $0.12 cap)", () => {
  it("the quote gives a minimum and suggested cap; a cap below the minimum is refused before any request", async () => {
    const a = await startArena({ key: "sk-or-v1-test-not-used" });
    expect((await a.save(frontier())).status).toBe(200);
    const q = (await a.call("GET", "/api/quote?hands=10&maxUsd=0.12")).body as unknown as Quote;
    const guide = q.capGuide!;
    expect(guide.largestRequestModel).toBe("Claude Fable 5.1");
    expect(guide.minimumUsd).toBeGreaterThan(0.12);
    expect(guide.suggestedUsd).toBeGreaterThan(guide.minimumUsd);
    const r = await a.call("POST", "/api/control/start", { mode: "live", hands: 10, maxUsd: 0.12, quoteId: q.quoteId, confirmation: "START LIVE SESSION" });
    expect(r.status).toBe(409);
    expect(String(r.body.error)).toMatch(/would end this game during the first hand.*Claude Fable 5\.1.*Use at least \$/);
    expect(a.server.started.live).toBe(0);
    // Budget lineup: the old small caps still work.
    expect((await a.save(lineupFromPreset(registry, "budget"))).status).toBe(200);
    const qb = (await a.call("GET", "/api/quote?hands=10&maxUsd=0.05")).body as unknown as Quote;
    expect(qb.capGuide!.minimumUsd).toBeLessThanOrEqual(0.05);
  });

  it("at the minimum cap, a full hand of worst-case reservations settled at typical cost never runs out", () => {
    const lineup = resolveLineup(registry, frontier(), { promptTokens: estimatePromptSize(registry.defaultSeats()) }).lineup!;
    const guide = capGuidance(lineup.seats, lineup.maxPerDecisionUsd, 1, 5);
    const rows = estimates(lineup.seats, lineup.maxPerDecisionUsd);
    const budget = new BudgetManager({ totalUsd: 5, maxPerDecisionUsd: lineup.maxPerDecisionUsd, sessionCapUsd: guide.minimumUsd });
    // One hand: 11 decisions around the table, each reserving its worst case and costing a typical decision.
    for (let i = 0; i < 11; i++) {
      const row = rows[i % 6]!;
      const r = budget.reserve(row.model.id, row.perRequest);
      expect(r.ok, `decision ${i + 1} (${row.model.label})`).toBe(true);
      if (r.ok) budget.settle(r.reservation, { reportedUsd: row.typical });
    }
  });
});

describe("roster", () => {
  it("gives every seat its own agent, even when two seats play the same model", () => {
    const opus = registry.get("anthropic/claude-opus-5.5");
    const roster = buildRoster({
      seats: [opus, opus, ...registry.defaultSeats().slice(2)],
      client: new OpenRouterClient({ apiKey: "unused", baseUrl: "http://127.0.0.1:9" }),
      budget: new BudgetManager({ totalUsd: 5, maxPerDecisionUsd: 0.15 }),
      telemetry: new AgentTelemetry(),
      timeoutMs: 1_000,
      dataCollection: "deny",
    });
    expect(roster.occupants.map((o) => o.agentId)).toEqual(["agent-s0-anthropic", "agent-s1-anthropic", "agent-s2-google", "agent-s3-deepseek", "agent-s4-qwen", "agent-s5-meta"]);
    expect(roster.agentFor(roster.occupants[1]!).model.id).toBe(opus.id);
  });
});

describe("model check", () => {
  it("practice: one mock decision through the real agent and validator returns a legal action", async () => {
    const a = await startArena();
    expect((await a.save(frontier())).status).toBe(200);
    const r = await a.call("POST", "/api/control/probe", { mode: "practice", seat: 1 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ modelId: "anthropic/claude-fable-5.1", mode: "practice", legal: true, source: "model", costUsd: 0, leaks: 0 });
    expect(a.server.started).toEqual({ practice: 0, live: 0, probes: 0 });
  });

  it("live: refused without the typed confirmation or a key; never sent by tests", async () => {
    const a = await startArena();
    expect(await a.call("POST", "/api/control/probe", { mode: "live", seat: 0 })).toMatchObject({ status: 400, body: { error: `a live model check needs the confirmation "${PROBE_CONFIRMATION_PHRASE}"` } });
    expect(await a.call("POST", "/api/control/probe", { mode: "live", seat: 0, confirmation: PROBE_CONFIRMATION_PHRASE })).toMatchObject({
      status: 409,
      body: { error: "OPENROUTER_API_KEY is not configured on the arena server" },
    });
    expect((await a.call("POST", "/api/control/probe", { mode: "practice", seat: 9 })).status).toBe(400);
    expect(a.server.started.probes).toBe(0);
  });
});

