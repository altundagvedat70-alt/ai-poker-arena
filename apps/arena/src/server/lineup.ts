import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { sql } from "drizzle-orm";
import {
  LINEUP_LIMITS,
  LineupSettingsSchema,
  assessCatalog,
  defaultLineup,
  fetchCatalog,
  lineupFromPreset,
  resolveLineup,
  type CatalogEntry,
  type LineupSettings,
  type ModelAvailability,
  type ModelConfig,
  type ModelRegistry,
  type ResolvedLineup,
} from "@arena/ai";
import { schema, type ArenaDb } from "@arena/db";
import type { LineupEvaluation, ModelInfo, ModelsState, SeatEstimate } from "@arena/protocol";
import { DECISIONS_PER_HAND, estimatePromptSize, estimates } from "../runs/shared";
import { rosterEntry } from "./ArenaSession";
import type { TableLease } from "./ownership";

/*
 * The owner's AI lineup: stored server-side (Postgres when persistence is on,
 * otherwise a JSON file beside the budget ledger), so it is the same in every
 * browser and survives restarts. A run takes a resolved, frozen copy when it
 * starts (see ArenaServer.start); saving here never touches a running game.
 */

interface LineupStore {
  load(): Promise<{ settings: unknown; updatedAt: string } | null>;
  save(settings: LineupSettings): Promise<string>;
}

class DbLineupStore implements LineupStore {
  constructor(
    private readonly db: ArenaDb,
    private readonly key: string,
    private readonly lease?: TableLease,
  ) {}
  async load() {
    const rows = await this.db.select().from(schema.lineupSettings).where(sql`${schema.lineupSettings.tableKey} = ${this.key}`);
    return rows[0] ? { settings: rows[0].settings, updatedAt: rows[0].updatedAt.toISOString() } : null;
  }
  async save(settings: LineupSettings) {
    const updatedAt = new Date();
    await this.db.transaction(async (tx) => {
      // Only the server that owns the table writes (fenced like every other write).
      if (this.lease) await this.lease.guard(tx);
      await tx
        .insert(schema.lineupSettings)
        .values({ tableKey: this.key, settings, updatedAt })
        .onConflictDoUpdate({ target: schema.lineupSettings.tableKey, set: { settings, updatedAt } });
    });
    return updatedAt.toISOString();
  }
}

class FileLineupStore implements LineupStore {
  constructor(private readonly path: string) {}
  async load() {
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as { settings: unknown; updatedAt: string };
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  async save(settings: LineupSettings) {
    const updatedAt = new Date().toISOString();
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ settings, updatedAt }, null, 2));
    renameSync(tmp, this.path);
    return updatedAt;
  }
}

export interface LineupServiceOptions {
  registry: ModelRegistry;
  db?: ArenaDb;
  lease?: TableLease;
  tableKey: string;
  /** Used without a database. */
  filePath: string;
  /** The public catalog (tests inject a fixture); null disables catalog checks. */
  fetchCatalog?: (() => Promise<CatalogEntry[]>) | null;
  catalogTtlMs?: number;
}

const CATALOG_TTL_MS = 10 * 60_000;

export class LineupService {
  private readonly store: LineupStore;
  private settings: LineupSettings;
  private updatedAt: string | null = null;
  private catalog: { at: number; availability: Map<string, ModelAvailability> } | null = null;
  private catalogError: string | null = null;
  private catalogLoading: Promise<void> | null = null;
  private readonly promptTokens: number;

  private constructor(private readonly o: LineupServiceOptions) {
    this.store = o.db ? new DbLineupStore(o.db, o.tableKey, o.lease) : new FileLineupStore(o.filePath);
    this.settings = defaultLineup(o.registry);
    this.promptTokens = estimatePromptSize(o.registry.defaultSeats());
  }

  static async create(o: LineupServiceOptions): Promise<LineupService> {
    const service = new LineupService(o);
    const stored = await service.store.load();
    if (stored) {
      // A stored lineup that no longer resolves (a model removed from the configuration) is kept
      // visible but replaced by the default for play; the owner sees why on the Models screen.
      const parsed = LineupSettingsSchema.safeParse(stored.settings);
      if (parsed.success && resolveLineup(o.registry, parsed.data, { promptTokens: service.promptTokens }).lineup) {
        service.settings = parsed.data;
        service.updatedAt = stored.updatedAt;
      } else {
        console.warn("lineup: the stored lineup is no longer valid; using the default preset");
      }
    }
    return service;
  }

  get current(): LineupSettings {
    return structuredClone(this.settings);
  }

  private availability(): Map<string, ModelAvailability> | undefined {
    return this.catalog?.availability;
  }

  /** Refresh the catalog check if it is older than the TTL (or forced). Never throws. */
  async refreshCatalog(force = false): Promise<void> {
    const fetcher = this.o.fetchCatalog === undefined ? () => fetchCatalog() : this.o.fetchCatalog;
    if (!fetcher) return;
    const fresh = this.catalog && Date.now() - this.catalog.at < (this.o.catalogTtlMs ?? CATALOG_TTL_MS);
    if (fresh && !force) return;
    this.catalogLoading ??= (async () => {
      try {
        const entries = await fetcher();
        this.catalog = { at: Date.now(), availability: assessCatalog(this.o.registry.models, entries) };
        this.catalogError = null;
      } catch (error) {
        this.catalogError = `catalog check failed: ${(error as Error).message}`.slice(0, 200);
      } finally {
        this.catalogLoading = null;
      }
    })();
    await this.catalogLoading;
  }

  /** Resolve the given (or current) settings: a frozen lineup for a run, or the reasons it cannot be one. */
  resolve(settings: unknown = this.settings) {
    return resolveLineup(this.o.registry, settings, { promptTokens: this.promptTokens, ...(this.availability() ? { availability: this.availability()! } : {}) });
  }

  /** The lineup a new run plays (always resolvable: invalid settings are refused when saved). */
  frozen(): ResolvedLineup {
    const r = this.resolve();
    if (r.lineup) return r.lineup;
    // The configuration changed under a stored lineup: fall back to the default rather than refuse to play.
    const fallback = this.resolve(defaultLineup(this.o.registry));
    if (!fallback.lineup) throw new Error("the default lineup does not resolve");
    return fallback.lineup;
  }

  evaluate(settings: unknown = this.settings): LineupEvaluation {
    const r = this.resolve(settings);
    if (!r.lineup) return { hash: null, issues: r.issues, liveReady: false, seats: [], perHandTypicalUsd: 0, perHandWorstUsd: 0 };
    return { hash: r.lineup.hash, issues: r.issues, liveReady: r.liveReady, ...seatEstimates(r.lineup) };
  }

  async save(input: unknown): Promise<{ ok: true; state: ModelsState } | { ok: false; status: number; error: string; evaluation?: LineupEvaluation }> {
    const parsed = LineupSettingsSchema.safeParse(input);
    if (!parsed.success) return { ok: false, status: 400, error: "invalid lineup settings" };
    const r = this.resolve(parsed.data);
    if (!r.lineup) return { ok: false, status: 400, error: r.issues.find((i) => i.level === "error")?.message ?? "invalid lineup", evaluation: this.evaluate(parsed.data) };
    this.updatedAt = await this.store.save(parsed.data);
    this.settings = parsed.data;
    return { ok: true, state: await this.state(false) };
  }

  /** The Models screen: catalog status, models, presets, the saved lineup and its evaluation. */
  async state(runActive: boolean): Promise<ModelsState> {
    await this.refreshCatalog();
    const availability = this.availability();
    const latency = await this.observedLatency();
    const models: ModelInfo[] = this.o.registry.models.map((m) => modelInfo(m, availability?.get(m.id), latency.get(m.id) ?? null));
    return {
      catalog: { snapshot: this.o.registry.catalogSnapshot ?? "", checkedAt: this.catalog ? new Date(this.catalog.at).toISOString() : null, error: this.catalogError },
      models,
      presets: Object.entries(this.o.registry.presets).map(([name, p]) => ({ name, label: p.label, description: p.description, settings: lineupFromPreset(this.o.registry, name) })),
      settings: this.current,
      evaluation: this.evaluate(),
      limits: {
        decisionTimeoutMs: { ...LINEUP_LIMITS.decisionTimeoutMs },
        maxPerDecisionUsd: { ...LINEUP_LIMITS.maxPerDecisionUsd },
        maxTokens: { ...LINEUP_LIMITS.maxTokens },
      },
      runActive,
      updatedAt: this.updatedAt,
    };
  }

  /** p50/p90 latency per model from this arena's recorded live decisions (practice runs use a mock provider and are excluded). */
  private async observedLatency(): Promise<Map<string, { decisions: number; p50Ms: number; p90Ms: number }>> {
    const out = new Map<string, { decisions: number; p50Ms: number; p90Ms: number }>();
    if (!this.o.db) return out;
    try {
      const rows = (await this.o.db.execute(sql`
        select model_id, count(*)::int as n,
               percentile_cont(0.5) within group (order by latency_ms) as p50,
               percentile_cont(0.9) within group (order by latency_ms) as p90
        from ai_decisions
        where latency_ms is not null and model_id is not null and provider is not null and provider <> 'MockProvider'
        group by model_id`)) as unknown as { rows?: Record<string, unknown>[] } | Record<string, unknown>[];
      const list = Array.isArray(rows) ? rows : (rows.rows ?? []);
      for (const r of list) out.set(String(r.model_id), { decisions: Number(r.n), p50Ms: Math.round(Number(r.p50)), p90Ms: Math.round(Number(r.p90)) });
    } catch {
      // Statistics are informational; never fail the screen over them.
    }
    return out;
  }
}

function seatEstimates(lineup: ResolvedLineup): { seats: SeatEstimate[]; perHandTypicalUsd: number; perHandWorstUsd: number } {
  const rows = estimates(lineup.seats, lineup.maxPerDecisionUsd);
  const seats = rows.map((r, seat) => ({
    seat,
    modelId: r.model.id,
    label: r.model.label,
    tier: r.model.tier,
    reasoning: rosterEntry(r.model, seat).reasoning,
    maxTokens: r.model.maxTokens,
    perRequestWorstUsd: round(r.perRequest),
    typicalPerDecisionUsd: round(r.typical),
  }));
  const avg = (f: (r: (typeof rows)[number]) => number) => rows.reduce((a, r) => a + f(r), 0) / rows.length;
  return { seats, perHandTypicalUsd: round(avg((r) => r.typical) * DECISIONS_PER_HAND), perHandWorstUsd: round(avg((r) => r.perDecisionWorst) * DECISIONS_PER_HAND) };
}

function latencyNote(m: ModelConfig): string {
  const r = m.reasoning;
  if (!r.supported) return "No reasoning: usually the quickest to answer.";
  if (r.mandatory) return `Always reasons (provider default: ${r.providerDefault ?? "unspecified"}). Expect slower turns, more so at higher effort; allow 45 s or more for medium and above.`;
  if (r.maxTokens !== undefined) return `Reasoning capped at ${r.maxTokens} tokens, which bounds its latency.`;
  return `Reasons by default (${r.providerDefault ?? "provider default"}); effort "none" or "low" answers faster.`;
}

function modelInfo(m: ModelConfig, availability: ModelAvailability | undefined, observed: ModelInfo["observedLatency"]): ModelInfo {
  const live = availability?.live;
  const perM = (n: number) => Math.round(n * 1e6 * 1e4) / 1e4;
  const reasoningPrice = Math.max(m.pricing.internalReasoning ?? 0, live?.internalReasoning ?? 0);
  return {
    id: m.id,
    label: m.label,
    family: m.family,
    tier: m.tier,
    pricePerMTok: {
      input: perM(Math.max(m.pricing.prompt, live?.prompt ?? 0)),
      output: perM(Math.max(m.pricing.completion, live?.completion ?? 0)),
      reasoning: reasoningPrice > 0 ? perM(reasoningPrice) : null,
    },
    reasoning: {
      supported: m.reasoning.supported,
      mandatory: m.reasoning.mandatory,
      efforts: [...m.reasoning.efforts],
      providerDefault: m.reasoning.providerDefault ?? null,
      configured: rosterEntry(m, 0).reasoning,
    },
    maxTokens: m.maxTokens,
    maxTokensCeiling: Math.min(m.maxTokensCeiling ?? m.maxTokens, LINEUP_LIMITS.maxTokens.max),
    availability: availability ? { status: availability.status, detail: availability.detail } : { status: "unchecked", detail: null },
    observedLatency: observed,
    latencyNote: latencyNote(m),
  };
}

function round(usd: number): number {
  return Math.round(usd * 1e6) / 1e6;
}
