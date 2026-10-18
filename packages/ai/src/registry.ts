import { z } from "zod";
import { ReasoningEffortSchema, SeatSettingSchema, type SeatSetting } from "@arena/protocol";

export { SeatSettingSchema, type SeatSetting };

const PriceSchema = z.number().nonnegative();
export const EffortSchema = ReasoningEffortSchema;
export type ReasoningEffort = z.infer<typeof EffortSchema>;

export const ModelConfigSchema = z.object({
  /** Exact OpenRouter model ID. Never an alias such as "~…latest". */
  id: z.string().regex(/^[a-z0-9-]+\/[a-z0-9.:-]+$/, "exact OpenRouter model ID"),
  canonicalSlug: z.string(),
  family: z.string(),
  label: z.string(),
  /** USD per token (and per request), snapshot from the OpenRouter catalog. */
  pricing: z.object({
    prompt: PriceSchema,
    completion: PriceSchema,
    request: PriceSchema.default(0),
    internalReasoning: PriceSchema.optional(),
    /**
     * Conditional prices. One with `minPromptTokens` applies only to prompts at
     * least that long (long-context pricing); one without a condition we can
     * evaluate (time of day) is always assumed, to stay conservative.
     */
    overrides: z
      .array(z.object({ minPromptTokens: z.number().int().positive().optional(), prompt: PriceSchema.optional(), completion: PriceSchema.optional() }))
      .default([]),
  }),
  /** Price class, for presets and the Models screen. */
  tier: z.enum(["economy", "balanced", "frontier"]).default("economy"),
  /** Completion budget per request, reasoning included. */
  maxTokens: z.number().int().positive(),
  /** The highest `maxTokens` the owner may choose for this model. */
  maxTokensCeiling: z.number().int().positive().optional(),
  reasoning: z
    .object({
      supported: z.boolean(),
      /** null = the provider's default effort (plan decision D5). */
      effort: EffortSchema.nullable(),
      /** The model always reasons (catalog `reasoning.mandatory`): effort "none" is not accepted. */
      mandatory: z.boolean().default(false),
      /** Efforts the catalog lists for this model (`reasoning.supported_efforts`); empty = no effort control. */
      efforts: z.array(EffortSchema).default([]),
      /** The provider's default effort, from the catalog (informational). */
      providerDefault: EffortSchema.nullable().optional(),
      /**
       * Reasoning token budget (`reasoning.max_tokens`), for models that take a
       * budget rather than an effort level (catalog `reasoning.supports_max_tokens`).
       * OpenRouter accepts an effort or a budget, not both.
       */
      maxTokens: z.number().int().positive().optional(),
    })
    .refine((r) => !(r.effort !== null && r.maxTokens !== undefined), "set reasoning.effort or reasoning.maxTokens, not both"),
  temperature: z.number().min(0).max(2).optional(),
});
export type ModelConfig = z.infer<typeof ModelConfigSchema>;

export const PresetSchema = z.object({
  label: z.string(),
  description: z.string(),
  decisionTimeoutMs: z.number().int().positive(),
  maxPerDecisionUsd: z.number().positive(),
  seats: z.array(SeatSettingSchema).length(6),
});
export type Preset = z.infer<typeof PresetSchema>;

export const ModelsFileSchema = z.object({
  catalogSnapshot: z.string(),
  models: z.array(ModelConfigSchema).min(1),
  presets: z.record(z.string(), PresetSchema).default({}),
  defaultPreset: z.string().optional(),
});

/**
 * The configured models. Lookups are exact: an unknown model ID is an error,
 * never a reason to pick another model.
 */
export class ModelRegistry {
  private readonly byId: Map<string, ModelConfig>;

  /**
   * `models`: every model the owner may seat. `presets`: named lineups; the
   * default preset (or, without presets, the first six models) is the table
   * the CLI runner and a fresh arena use.
   */
  constructor(
    readonly models: readonly ModelConfig[],
    readonly presets: Readonly<Record<string, Preset>> = {},
    readonly defaultPreset?: string,
    readonly catalogSnapshot?: string,
  ) {
    this.byId = new Map(models.map((m) => [m.id, m]));
    if (this.byId.size !== models.length) throw new Error("Duplicate model IDs in configuration");
    for (const [name, preset] of Object.entries(presets)) {
      for (const seat of preset.seats) if (!this.byId.has(seat.modelId)) throw new Error(`Preset ${name}: model ${seat.modelId} is not configured`);
    }
    if (defaultPreset !== undefined && !presets[defaultPreset]) throw new Error(`Default preset ${defaultPreset} is not defined`);
  }

  static fromJson(json: unknown): ModelRegistry {
    const file = ModelsFileSchema.parse(json);
    return new ModelRegistry(file.models, file.presets, file.defaultPreset, file.catalogSnapshot);
  }

  /** The default table: the default preset's models with their configured settings. */
  defaultSeats(): ModelConfig[] {
    const preset = this.defaultPreset ? this.presets[this.defaultPreset] : undefined;
    if (preset) return preset.seats.map((s) => this.get(s.modelId));
    return this.models.slice(0, 6);
  }

  get(id: string): ModelConfig {
    const model = this.byId.get(id);
    if (!model) throw new Error(`Model ${id} is not configured`);
    return model;
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  /**
   * Compare the configuration with the live catalog (GET /api/v1/models).
   * Reports missing models, deprecations and price changes; never changes
   * the configuration itself.
   */
  checkAgainstCatalog(catalog: { id: string; pricing?: Record<string, unknown>; expiration_date?: string | null }[]): string[] {
    const problems: string[] = [];
    const live = new Map(catalog.map((m) => [m.id, m]));
    for (const m of this.models) {
      const entry = live.get(m.id);
      if (!entry) {
        problems.push(`${m.id}: not in the OpenRouter catalog`);
        continue;
      }
      if (entry.expiration_date) problems.push(`${m.id}: deprecated, expires ${entry.expiration_date}`);
      const price = (key: string) => Number((entry.pricing as Record<string, string> | undefined)?.[key] ?? NaN);
      if (price("prompt") > m.pricing.prompt || price("completion") > m.pricing.completion) {
        problems.push(
          `${m.id}: catalog price rose (prompt ${price("prompt")}, completion ${price("completion")}) above configured (${m.pricing.prompt}, ${m.pricing.completion})`,
        );
      }
    }
    return problems;
  }
}

/** Highest per-token prices that could apply to a prompt of this size, for conservative estimates. */
export function worstCasePrices(model: ModelConfig, promptTokens = Number.POSITIVE_INFINITY): { prompt: number; completion: number; request: number } {
  const applicable = model.pricing.overrides.filter((o) => o.minPromptTokens === undefined || promptTokens >= o.minPromptTokens);
  const prompts = [model.pricing.prompt, ...applicable.map((o) => o.prompt ?? 0)];
  const completions = [
    model.pricing.completion,
    model.pricing.internalReasoning ?? 0,
    ...applicable.map((o) => o.completion ?? 0),
  ];
  return { prompt: Math.max(...prompts), completion: Math.max(...completions), request: model.pricing.request };
}

/**
 * Conservative token count for a prompt: one token per 3 characters (real
 * tokenizers average about 4 for this text) plus per-message overhead.
 */
export function estimatePromptTokens(messages: { content: string }[]): number {
  return messages.reduce((sum, m) => sum + Math.ceil(m.content.length / 3) + 8, 16);
}

/** The most a single request can cost: full prompt plus every completion token. */
export function maxRequestCostUsd(model: ModelConfig, promptTokens: number): number {
  const p = worstCasePrices(model, promptTokens);
  return promptTokens * p.prompt + model.maxTokens * p.completion + p.request;
}
