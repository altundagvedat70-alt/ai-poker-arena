/**
 * AI table runner.
 *
 *   pnpm arena:ai models                      check config/models.json against the live catalog (no key needed)
 *   pnpm arena:ai estimate                    cost estimates, no network
 *   pnpm arena:ai smoke                       live: print the estimate only
 *   pnpm arena:ai smoke --confirm             live: one decision per model (6 decisions), capped at $0.05 (--max-usd)
 *   pnpm arena:ai table --mock --hands 20     six agents against the local mock (no cost)
 *   pnpm arena:ai table --live --hands 100 --approved-full-live-run
 *
 * Live commands read OPENROUTER_API_KEY from the environment or .env, and
 * stop with setup instructions if it is missing. The key is never printed.
 * Spending is tracked in .arena/budget-ledger.json across runs.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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

async function runTable(opts: { live: boolean; hands: number }): Promise<void> {
  const telemetry = new AgentTelemetry();
  const mock = opts.live ? null : await startMockOpenRouter({ apiKey: "mock-key", costPerRequest: 0.0001 });
  const budget = opts.live
    ? new BudgetManager({ totalUsd: LIMITS.budgetUsd, maxPerDecisionUsd: LIMITS.maxPerDecisionUsd, ledgerPath: LEDGER })
    : new BudgetManager({ totalUsd: LIMITS.budgetUsd, maxPerDecisionUsd: LIMITS.maxPerDecisionUsd });
  const client = new OpenRouterClient({
    apiKey: opts.live ? apiKeyOrExit() : "mock-key",
    ...(mock ? { baseUrl: mock.url } : {}),
    appTitle: "AI Poker Arena",
  });
  const roster = buildRoster({ registry, client, budget, telemetry, timeoutMs: LIMITS.decisionTimeoutMs, dataCollection: "deny" });
  const scheduler = new RealScheduler();
  const actor = new TableActor(
    { ...DEFAULT_TABLE_CONFIG, tableId: `${opts.live ? "live" : "mock"}-${Date.now()}`, name: "AI table", agentTimeoutMs: LIMITS.decisionTimeoutMs, interHandMs: 200 },
    { scheduler },
  );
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
  actor.subscribe({
    handEnded: () => {
      ended++;
      // Listeners must not call commands inside the transition: defer.
      if (ended >= opts.hands) queueMicrotask(() => actor.pause("hand limit reached"));
    },
    integrityViolation: () => integrity++,
  });
  const manager = new AgentManager({ actor, scheduler, agentFor: roster.agentFor, minThinkDisplayMs: 0 });
  manager.start();
  roster.occupants.forEach((occupant, seat) => actor.setSeatPolicy(seat, { refill: occupant }));
  actor.start();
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
  console.log(`${ended} hands played; chip ledger ${actor.chipAudit().balanced ? "balanced" : "UNBALANCED"}; integrity violations: ${integrity}`);
  summarize(telemetry, budget);
}

/** Session cap for the smoke test: --max-usd, default $0.05, never above the ledger budget. */
function smokeCapUsd(): number {
  const cap = option("max-usd", 0.05);
  if (!(cap > 0) || cap > LIMITS.budgetUsd) {
    console.error(`--max-usd must be a positive amount up to $${LIMITS.budgetUsd}`);
    process.exit(2);
  }
  return cap;
}

/** One live decision per model, through the full table pipeline. */
async function smoke(): Promise<void> {
  printEstimates();
  console.log(`Smoke session cap: $${smokeCapUsd()} (requests that would exceed it are not sent).`);
  if (!flag("confirm")) {
    console.log("\nDry run: no request sent. Re-run with --confirm to make one live decision per model.");
    return;
  }
  const key = apiKeyOrExit();
  const telemetry = new AgentTelemetry();
  // The smoke test has its own hard cap; spending still counts against the ledger.
  const budget = new BudgetManager({ totalUsd: LIMITS.budgetUsd, maxPerDecisionUsd: LIMITS.maxPerDecisionUsd, ledgerPath: LEDGER, sessionCapUsd: smokeCapUsd() });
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
      await runTable({ live: true, hands });
    } else if (flag("mock")) {
      await runTable({ live: false, hands });
    } else {
      throw new Error("Choose --mock or --live");
    }
    break;
  }
  default:
    console.error("Commands: models | estimate | smoke [--confirm] | table --mock|--live [--hands N]");
    process.exit(1);
}
