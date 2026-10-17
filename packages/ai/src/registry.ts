import { z } from "zod";

const PriceSchema = z.number().nonnegative();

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
  /** Completion budget per request, reasoning included. */
  maxTokens: z.number().int().positive(),
  reasoning: z
    .object({
      supported: z.boolean(),
      /** null = the provider's default effort (plan decision D5). */
      effort: z.enum(["max", "xhigh", "high", "medium", "low", "minimal", "none"]).nullable(),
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

export const ModelsFileSchema = z.object({
  catalogSnapshot: z.string(),
  models: z.array(ModelConfigSchema).min(1),
});

/**
 * The configured models. Lookups are exact: an unknown model ID is an error,
 * never a reason to pick another model.
 */
export class ModelRegistry {
  private readonly byId: Map<string, ModelConfig>;

  constructor(readonly models: readonly ModelConfig[]) {
    this.byId = new Map(models.map((m) => [m.id, m]));
    if (this.byId.size !== models.length) throw new Error("Duplicate model IDs in configuration");
  }

  static fromJson(json: unknown): ModelRegistry {
    return new ModelRegistry(ModelsFileSchema.parse(json).models);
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
