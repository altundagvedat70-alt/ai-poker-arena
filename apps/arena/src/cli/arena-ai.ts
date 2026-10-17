/**
 * AI table runner.
 *
 *   pnpm arena:ai models                      check config/models.json against the live catalog (no key needed)
 *   pnpm arena:ai estimate                    cost estimates, no network
 *   pnpm arena:ai smoke                       live: print the estimate only
 *   pnpm arena:ai smoke --confirm             live: one decision per model (6 decisions), capped at $0.05 (--max-usd)
 *   pnpm arena:ai table --mock --hands 20     six agents against the local mock (no cost)
 *   pnpm arena:ai table --live --hands 20 --max-usd 0.25 --approved-full-live-run
 *
 * Live commands read OPENROUTER_API_KEY from the environment or .env, and
 * stop with setup instructions if it is missing. The key is never printed.
 * Spending is tracked in .arena/budget-ledger.json across runs.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  AgentTelemetry,
  BudgetManager,
  ModelRegistry,
  OpenRouterClient,
  buildMessages,
  estimatePromptTokens,
  fallbackIntent,
  maxRequestCostUsd,
  type AgentDecision,
  type DecisionRecord,
} from "@arena/ai";
import { startMockOpenRouter } from "@arena/mock-openrouter";
import { projectForAgent } from "@arena/projector";
import type { AgentView } from "@arena/protocol";
import { connect, runMigrations } from "@arena/db";
import { AgentManager, type DecisionMaker } from "../agents/AgentManager";
import { HandRecorder } from "../recording/HandRecorder";
import { buildRoster } from "../agents/roster";
import { TableActor } from "../table/TableActor";
import { FakeScheduler, RealScheduler } from "../table/scheduler";
import { DEFAULT_TABLE_CONFIG } from "../table/types";

const ROOT = resolve(import.meta.dirname, "../../../..");
const MODELS_FILE = resolve(ROOT, "config/models.json");
const LEDGER = resolve(ROOT, ".arena/budget-ledger.json");

/** Limits from the M2 brief. */
const LIMITS = { budgetUsd: 5, maxPerDecisionUsd: 0.02, decisionTimeoutMs: 30_000, maxHands: 100 } as const;
/** Worst case per decision: first try, one transient retry, one repair. */
const MAX_ATTEMPTS = 3;

const args = process.argv.slice(2);
const command = args[0];
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string, fallback: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : fallback;
};

try {
  process.loadEnvFile(resolve(ROOT, ".env"));
} catch {
  // No .env: rely on the process environment.
}

const registry = ModelRegistry.fromJson(JSON.parse(readFileSync(MODELS_FILE, "utf8")));

function apiKeyOrExit(): string {
  const key = process.env.OPENROUTER_API_KEY?.trim();
  if (key) return key;
  console.error(
    [
      "OPENROUTER_API_KEY is not set, so no live request was made.",
      "",
      "To enable live runs:",
      "  1. Create a key at https://openrouter.ai/settings/keys",
      "     (recommended: give the key its own credit limit, e.g. $5, as a hard provider-side cap).",
      "  2. Add it to ai-poker-arena/.env (gitignored), on its own line:",
      "       OPENROUTER_API_KEY=<your key>",
      "  3. Run `pnpm arena:ai smoke` to see the estimate, then `pnpm arena:ai smoke --confirm`.",
    ].join("\n"),
  );
  process.exit(2);
}

/** A representative decision prompt: a dealt hand from a local table, no network. */
function sampleView(): AgentView {
  const scheduler = new FakeScheduler();
  const actor = new TableActor({ ...DEFAULT_TABLE_CONFIG, tableId: "estimate", name: "estimate" }, { scheduler });
  registry.models.forEach((m, seat) => actor.setSeatPolicy(seat, { refill: { kind: "ai", agentId: `a${seat}`, modelId: m.id, label: m.label } }));
  actor.start();
  const view = projectForAgent(actor.projectionSource(), actor.openTurn!.seat);
  actor.stop();
  return view;
}

function estimates() {
  const messages = buildMessages(sampleView());
  // Late-street prompts carry more history; assume twice the preflop length.
  const promptTokens = estimatePromptTokens(messages) * 2;
  return registry.models.map((m) => {
    const perRequest = maxRequestCostUsd(m, promptTokens);
    // Typical: the prompt plus ~300 completion tokens (JSON + modest reasoning).
    const typical = promptTokens * m.pricing.prompt + Math.min(300, m.maxTokens) * m.pricing.completion;
    // The budget caps a whole decision (all attempts) at maxPerDecisionUsd.
    return { model: m, promptTokens, perRequest, perDecisionWorst: Math.min(perRequest * MAX_ATTEMPTS, LIMITS.maxPerDecisionUsd), typical };
  });
}

function printEstimates(): void {
  const rows = estimates();
  console.log(`Prompt size assumed: ~${rows[0]!.promptTokens} tokens (conservative). Completion cap per request: maxTokens.`);
  console.log("");
  console.log(`model                              reserve/request   worst/decision (≤3 tries, cap $${LIMITS.maxPerDecisionUsd})   typical/decision`);
  for (const r of rows) {
    console.log(
      `${r.model.id.padEnd(34)} $${r.perRequest.toFixed(5).padStart(8)}          $${r.perDecisionWorst.toFixed(5).padStart(8)}                                $${r.typical.toFixed(6)}`,
    );
  }
  const smokeWorst = rows.reduce((a, r) => a + r.perDecisionWorst, 0);
  const smokeTypical = rows.reduce((a, r) => a + r.typical, 0);
  const perHandDecisions = 10; // about 10 AI decisions per six-handed hand
  const handTypical = (smokeTypical / rows.length) * perHandDecisions;
  const handWorst = (smokeWorst / rows.length) * perHandDecisions;
  console.log("");
  console.log(`Smoke test (one decision per model, 6 decisions): typical ≈ $${smokeTypical.toFixed(4)}, worst case ≤ $${smokeWorst.toFixed(4)}`);
  console.log(
    `Full run (${LIMITS.maxHands} hands × ~${perHandDecisions} decisions): typical ≈ $${(handTypical * LIMITS.maxHands).toFixed(2)}, worst case ≤ $${(handWorst * LIMITS.maxHands).toFixed(2)} (budget cap $${LIMITS.budgetUsd} stops it earlier)`,
  );
  const over = rows.filter((r) => r.perRequest > LIMITS.maxPerDecisionUsd);
  console.log(
    over.length
      ? `WARNING: a single request exceeds the $${LIMITS.maxPerDecisionUsd} per-decision cap: ${over.map((r) => r.model.id).join(", ")}`
      : `Every model's first request fits the $${LIMITS.maxPerDecisionUsd} per-decision cap; retries are sent only while the decision's total stays within it.`,
  );
  console.log("Application-side budgeting cannot guarantee an exact provider billing ceiling; set a credit limit on the key for that.");
}

function summarize(telemetry: AgentTelemetry, budget: BudgetManager): void {
  console.log("");
  console.log("model                              decisions  sources                         errors                     p50/p95 ms   tokens in/out/reason   reported $   estimated $");
  for (const s of telemetry.statsByModel()) {
    const sources = Object.entries(s.bySource).map(([k, v]) => `${k}:${v}`).join(" ");
    const errors = Object.entries(s.errors).map(([k, v]) => `${k}:${v}`).join(" ") || "-";
    console.log(
      `${s.modelId.padEnd(34)} ${String(s.decisions).padStart(9)}  ${sources.padEnd(31)} ${errors.padEnd(26)} ${`${s.latency.p50}/${s.latency.p95}`.padStart(11)}   ${`${s.tokens.prompt}/${s.tokens.completion}/${s.tokens.reasoning}`.padEnd(20)}   ${s.cost.reportedUsd.toFixed(6).padStart(10)}   ${s.cost.estimatedUsd.toFixed(6).padStart(11)}`,
    );
  }
  const b = budget.snapshot();
  console.log("");
  console.log(
    `Budget: spent $${b.spentUsd.toFixed(6)} of $${b.totalUsd} (reported $${b.reportedUsd.toFixed(6)}, estimated-only $${b.unreportedUsd.toFixed(6)}, reserved in total $${b.reservedTotalUsd.toFixed(6)}, overrun $${b.overrunUsd.toFixed(6)}), remaining $${b.remainingUsd.toFixed(6)}, requests ${b.requests}, refused ${b.refused}`,
  );
}

/**
 * Information check: no payload a model receives may contain another seat's
 * hidden hole cards. Card tokens are matched exactly in the agent view (as
 * JSON strings) and in the outgoing prompt text (as whitespace-separated
 * tokens), against the hidden cards of every other seat at that moment.
 */
class InformationCheck {
  viewsChecked = 0;
  promptsChecked = 0;
  readonly leaks: string[] = [];

  constructor(private readonly actor: TableActor) {}

  private forbiddenFor(seat: number): Set<string> {
    const forbidden = new Set<string>();
    for (const s of this.actor.projectionSource().seats) {
      if (s.seat !== seat && s.dealtIn && s.holeCards && !s.shownCards) for (const c of s.holeCards) forbidden.add(c);
    }
    return forbidden;
  }

  view(seat: number, view: AgentView): void {
    this.viewsChecked++;
    const json = JSON.stringify(view);
    for (const card of this.forbiddenFor(seat)) if (json.includes(`"${card}"`)) this.leaks.push(`view for seat ${seat} contains ${card}`);
  }

  /** Called with every request sent to OpenRouter; the acting seat is the actor's open turn. */
  prompt(messages: { role: string; content: string }[]): void {
    const seat = this.actor.openTurn?.seat;
    if (seat === undefined) {
      this.leaks.push("a request was sent with no open turn");
      return;
    }
    this.promptsChecked++;
    const forbidden = this.forbiddenFor(seat);
    for (const m of messages) {
      if (m.role !== "user" && m.role !== "system") continue;
      for (const token of m.content.split(/[\s,;:()]+/)) if (forbidden.has(token)) this.leaks.push(`prompt for seat ${seat} contains ${token}`);
    }
  }
}

/** The real client, with every outgoing prompt passed through the information check first. */
class CheckedClient extends OpenRouterClient {
  constructor(
    options: ConstructorParameters<typeof OpenRouterClient>[0],
    private readonly check: InformationCheck,
  ) {
    super(options);
  }

  override chat(...args: Parameters<OpenRouterClient["chat"]>): ReturnType<OpenRouterClient["chat"]> {
    this.check.prompt(args[0].messages);
    return super.chat(...args);
  }
}

async function runTable(opts: { live: boolean; hands: number; sessionCapUsd: number | null }): Promise<void> {
  const telemetry = new AgentTelemetry();
  const mock = opts.live ? null : await startMockOpenRouter({ apiKey: "mock-key", costPerRequest: 0.0001 });
  const cap = opts.sessionCapUsd !== null ? { sessionCapUsd: opts.sessionCapUsd } : {};
  const budget = opts.live
    ? new BudgetManager({ totalUsd: LIMITS.budgetUsd, maxPerDecisionUsd: LIMITS.maxPerDecisionUsd, ledgerPath: LEDGER, ...cap })
    : new BudgetManager({ totalUsd: LIMITS.budgetUsd, maxPerDecisionUsd: LIMITS.maxPerDecisionUsd, ...cap });
  const scheduler = new RealScheduler();
  const tableId = `${opts.live ? "live" : "mock"}-${Date.now()}`;
  const actor = new TableActor(
    { ...DEFAULT_TABLE_CONFIG, tableId, name: "AI table", agentTimeoutMs: LIMITS.decisionTimeoutMs, interHandMs: 200 },
    { scheduler },
  );
  const info = new InformationCheck(actor);
  const client = new CheckedClient(
    {
      apiKey: opts.live ? apiKeyOrExit() : "mock-key",
      ...(mock ? { baseUrl: mock.url } : {}),
      appTitle: "AI Poker Arena",
    },
    info,
  );
  const roster = buildRoster({ registry, client, budget, telemetry, timeoutMs: LIMITS.decisionTimeoutMs, dataCollection: "deny" });
  const modelAt = (seat: number) => roster.occupants[seat]?.modelId ?? `seat ${seat}`;
  // --record: persist hands, events and AI decisions to DATABASE_URL.
  let db: ReturnType<typeof connect> | null = null;
  let recorder: HandRecorder | null = null;
  if (flag("record")) {
    if (!process.env.DATABASE_URL) throw new Error("--record needs DATABASE_URL (see .env.example)");
    db = connect(process.env.DATABASE_URL);
    await runMigrations(db.db);
    recorder = new HandRecorder(db.db);
    await recorder.registerTable(actor.config);
    actor.subscribe(recorder);
    telemetry.onRecord((r) => recorder!.aiDecision(r));
  }
  let ended = 0;
  let integrity = 0;
  const audits: { handNo: number; expected: number; actual: number; balanced: boolean }[] = [];
  const hands: { handNo: number; winners: { model: string; seat: number; amount: number; handRank: string | null }[]; net: Record<string, number> }[] = [];
  const actions = new Map<string, Map<string, number>>();
  const topUps = new Map<number, number>();
  let lastStacks: { seat: number; stack: number }[] = [];
  let handNo = 0;
  const outcomes = { applied: 0, stale: 0, rejected: 0 };
  actor.subscribe({
    event: (env) => {
      const e = env.event;
      if (e.type === "HandStarted") handNo = e.handNo;
      if (e.type === "ActionTaken") {
        const byKind = actions.get(modelAt(e.seat)) ?? new Map<string, number>();
        const key = `${e.action}${e.source === "model" ? "" : ` [${e.source}]`}`;
        byKind.set(key, (byKind.get(key) ?? 0) + 1);
        actions.set(modelAt(e.seat), byKind);
      }
      if (e.type === "HandEnded") {
        hands.push({
          handNo,
          winners: e.winners.map((w) => ({ model: modelAt(w.seat), seat: w.seat, amount: w.amount, handRank: w.handRank })),
          net: Object.fromEntries(e.net.map((n) => [modelAt(n.seat), n.amount])),
        });
        lastStacks = e.stacks;
      }
    },
    turn: (notice) => {
      if (notice.occupant.kind === "ai") info.view(notice.seat, projectForAgent(actor.projectionSource(), notice.seat));
    },
    sessionToppedUp: (record) => topUps.set(record.seat, (topUps.get(record.seat) ?? 0) + 1),
    handEnded: () => {
      ended++;
      // Chip conservation after every hand (the actor also checks after every command).
      audits.push({ handNo, ...actor.chipAudit() });
      // Listeners must not call commands inside the transition: defer.
      if (ended >= opts.hands) queueMicrotask(() => actor.pause("hand limit reached"));
    },
    integrityViolation: () => integrity++,
  });
  const manager = new AgentManager({
    actor,
    scheduler,
    agentFor: roster.agentFor,
    minThinkDisplayMs: 0,
    onDecision: (_decision, outcome) => outcomes[outcome]++,
  });
  manager.start();
  roster.occupants.forEach((occupant, seat) => actor.setSeatPolicy(seat, { refill: occupant }));
  actor.start();
  let pauseReason = "";
  actor.subscribe({ event: (env) => env.event.type === "TableStatusChanged" && env.event.status === "paused" && (pauseReason = env.event.reason) });
  while (actor.tableStatus !== "paused") await new Promise((r) => setTimeout(r, 100));
  manager.stop();
  actor.stop();
  await manager.idle();
  await mock?.close();
  if (recorder) {
    await recorder.flush();
    console.log(`Recorded to the database (${recorder.errors.length} write errors).`);
    await db!.close();
  }

  const unbalanced = audits.filter((a) => !a.balanced);
  // A pause requested mid-hand takes effect when the hand ends, so name the cause here.
  if (ended >= opts.hands) pauseReason = "hand limit reached";
  else if (telemetry.records.some((r) => r.source === "fallback_budget")) pauseReason = "AI budget exhausted (session cap)";
  console.log(`\nStopped: ${pauseReason || "?"}`);
  console.log(`${ended} hands completed; chip audit after every hand: ${audits.length - unbalanced.length}/${audits.length} balanced; integrity violations: ${integrity}`);
  console.log(
    `Information check: ${info.viewsChecked} agent views and ${info.promptsChecked} outgoing prompts checked, ${info.leaks.length} leaks${info.leaks.length ? `: ${info.leaks.slice(0, 5).join("; ")}` : ""}`,
  );
  console.log(`AI decisions submitted: applied ${outcomes.applied}, stale ${outcomes.stale}, rejected by the actor ${outcomes.rejected}`);

  console.log("\nWinners by hand:");
  for (const h of hands) {
    console.log(`  #${h.handNo}: ${h.winners.map((w) => `${w.model} (seat ${w.seat}) +${w.amount}${w.handRank ? ` ${w.handRank}` : ""}`).join(", ")}`);
  }
  console.log("\nActions by model (table actions; [source] marks anything not chosen by the model directly):");
  for (const [model, byKind] of actions) console.log(`  ${model.padEnd(30)} ${[...byKind].map(([k, n]) => `${k} ${n}`).join(", ")}`);
  console.log("\nChip balances (buy-in " + actor.config.buyIn + "):");
  for (const { seat, stack } of lastStacks) {
    const buyIns = 1 + (topUps.get(seat) ?? 0);
    console.log(`  seat ${seat} ${modelAt(seat).padEnd(30)} stack ${String(stack).padStart(6)}  buy-ins ${buyIns}  net ${stack - buyIns * actor.config.buyIn >= 0 ? "+" : ""}${stack - buyIns * actor.config.buyIn}`);
  }
  const latencies = telemetry.records.map((r) => r.latencyMs);
  const mean = latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : 0;
  console.log(`\nAI decisions: ${telemetry.records.length}; mean latency ${mean} ms`);
  const notable = telemetry.records.filter((r) => r.source !== "model" || r.errorClass || r.attempts > 1);
  console.log(`Fallbacks, corrections, retries and errors: ${notable.length}`);
  for (const r of notable) printDecision(r);
  summarize(telemetry, budget);

  // Full per-decision record (no key, no hidden cards beyond the deciding seat's own), gitignored.
  const out = resolve(ROOT, `.arena/runs/${tableId}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    JSON.stringify(
      { tableId, live: opts.live, handsRequested: opts.hands, handsCompleted: ended, stopReason: pauseReason, audits, hands, finalStacks: lastStacks, outcomes, information: { viewsChecked: info.viewsChecked, promptsChecked: info.promptsChecked, leaks: info.leaks }, budget: budget.snapshot(), decisions: telemetry.records },
      null,
      2,
    ),
  );
  console.log(`Run record: ${out.slice(ROOT.length + 1)}`);
  if (unbalanced.length || integrity || info.leaks.length) process.exitCode = 1;
}

/** Session cap from --max-usd (the smoke test defaults to $0.05), never above the ledger budget. */
function sessionCapUsd(fallback: number): number {
  const cap = option("max-usd", fallback);
  if (!(cap > 0) || cap > LIMITS.budgetUsd) {
    console.error(`--max-usd must be a positive amount up to $${LIMITS.budgetUsd}`);
    process.exit(2);
  }
  return cap;
}

/** One live decision per model, through the full table pipeline. */
async function smoke(): Promise<void> {
  printEstimates();
  console.log(`Smoke session cap: $${sessionCapUsd(0.05)} (requests that would exceed it are not sent).`);
  if (!flag("confirm")) {
    console.log("\nDry run: no request sent. Re-run with --confirm to make one live decision per model.");
    return;
  }
  const key = apiKeyOrExit();
  const telemetry = new AgentTelemetry();
  // The smoke test has its own hard cap; spending still counts against the ledger.
  const budget = new BudgetManager({ totalUsd: LIMITS.budgetUsd, maxPerDecisionUsd: LIMITS.maxPerDecisionUsd, ledgerPath: LEDGER, sessionCapUsd: sessionCapUsd(0.05) });
  const client = new OpenRouterClient({ apiKey: key, appTitle: "AI Poker Arena" });
  const roster = buildRoster({ registry, client, budget, telemetry, timeoutMs: LIMITS.decisionTimeoutMs, dataCollection: "deny" });
  const sampled = new Set<string>();
  const local: DecisionMaker = {
    // Seats whose model has already answered once play check/call locally (no request).
    async decide(view, ctx): Promise<AgentDecision> {
      const intent = view.legal.canCheck ? { kind: "check" as const } : view.legal.call ? { kind: "call" as const } : fallbackIntent(view.legal);
      return { intent, source: "test", fatal: false, record: { ...emptyRecord(ctx), finalIntent: intent } };
    },
  };
  const scheduler = new RealScheduler();
  const actor = new TableActor({ ...DEFAULT_TABLE_CONFIG, tableId: `smoke-${Date.now()}`, name: "smoke", agentTimeoutMs: LIMITS.decisionTimeoutMs, interHandMs: 0 }, { scheduler });
  const manager = new AgentManager({
    actor,
    scheduler,
    minThinkDisplayMs: 0,
    agentFor: (occupant) => {
      if (sampled.has(occupant.modelId)) return local;
      sampled.add(occupant.modelId);
      return roster.agentFor(occupant);
    },
  });
  manager.start();
  roster.occupants.forEach((occupant, seat) => actor.setSeatPolicy(seat, { refill: occupant }));
  actor.start();
  const deadline = Date.now() + 10 * 60_000;
  while (telemetry.records.length < registry.models.length && Date.now() < deadline && actor.tableStatus !== "paused") {
    await new Promise((r) => setTimeout(r, 100));
  }
  manager.stop();
  actor.stop();
  await manager.idle();
  console.log("\nSmoke test results (one live decision per model):");
  for (const r of telemetry.records) printDecision(r);
  summarize(telemetry, budget);
}

function printDecision(r: DecisionRecord): void {
  console.log(
    `- ${r.modelId}: ${r.source} ${JSON.stringify(r.finalIntent)} in ${r.latencyMs} ms, attempts ${r.attempts}, tokens ${r.promptTokens}/${r.completionTokens}/${r.reasoningTokens}, ` +
      `reported $${r.reportedCostUsd ?? "n/a"}, reserved $${r.reservedUsd.toFixed(5)}, served by ${r.servedModel ?? "?"} via ${r.provider ?? "?"}${r.errorClass ? `, ${r.errorClass}` : ""}${r.notes.length ? ` (${r.notes.join("; ")})` : ""}`,
  );
}

function emptyRecord(ctx: { tableId: string; handId: string; seat: number; stateVersion: number; turnId: string }): DecisionRecord {
  return {
    modelId: "local",
    agentId: "local",
    ...ctx,
    street: "",
    promptVersion: "",
    promptHash: "",
    rawContent: null,
    parsed: null,
    finalIntent: { kind: "check" },
    source: "test",
    errorClass: null,
    notes: [],
    attempts: 0,
    latencyMs: 0,
    promptTokens: null,
    completionTokens: null,
    reasoningTokens: null,
    cachedTokens: null,
    reservedUsd: 0,
    reportedCostUsd: null,
    estimatedCostUsd: null,
    generationId: null,
    servedModel: null,
    provider: null,
    rated: false,
    publicRationale: "",
  };
}

async function checkModels(): Promise<void> {
  const res = await fetch("https://openrouter.ai/api/v1/models");
  const catalog = ((await res.json()) as { data: { id: string; pricing?: Record<string, unknown>; expiration_date?: string | null }[] }).data;
  const problems = registry.checkAgainstCatalog(catalog);
  for (const m of registry.models) console.log(`${problems.some((p) => p.startsWith(m.id)) ? "!" : "✓"} ${m.id} (${m.family})`);
  if (problems.length) {
    console.log("\nProblems (configuration NOT changed; update config/models.json and MODEL-CONFIGURATION.md deliberately):");
    for (const p of problems) console.log(`- ${p}`);
    process.exitCode = 1;
  } else {
    console.log("\nAll six configured models are in the catalog, not deprecated, and no pricier than configured.");
  }
}

switch (command) {
  case "models":
    await checkModels();
    break;
  case "estimate":
    printEstimates();
    break;
  case "smoke":
    await smoke();
    break;
  case "table": {
    const hands = option("hands", 20);
    if (!(hands >= 1 && hands <= LIMITS.maxHands)) throw new Error(`--hands must be between 1 and ${LIMITS.maxHands}`);
    if (flag("live")) {
      if (!flag("approved-full-live-run")) {
        console.error("Live table runs need the owner's explicit approval: add --approved-full-live-run once it is given.");
        process.exit(3);
      }
      if (!args.includes("--max-usd")) {
        console.error("Live table runs need an explicit session cap: add --max-usd <amount>.");
        process.exit(3);
      }
      await runTable({ live: true, hands, sessionCapUsd: sessionCapUsd(LIMITS.budgetUsd) });
    } else if (flag("mock")) {
      await runTable({ live: false, hands, sessionCapUsd: args.includes("--max-usd") ? sessionCapUsd(LIMITS.budgetUsd) : null });
    } else {
      throw new Error("Choose --mock or --live");
    }
    break;
  }
  default:
    console.error("Commands: models | estimate | smoke [--confirm] | table --mock|--live [--hands N]");
    process.exit(1);
}
