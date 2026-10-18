import { z } from "zod";
import type { ModelConfig } from "./registry";

/*
 * The live OpenRouter catalog (GET /api/v1/models: public, free, no key).
 * Used to check the configured models before a game, never to pick or
 * substitute one: a model that is missing, deprecated or lacks a parameter
 * the agent sends is reported and cannot be seated for a live game.
 */

export const CATALOG_URL = "https://openrouter.ai/api/v1/models";

const Price = z.union([z.string(), z.number()]).optional().nullable();
export const CatalogEntrySchema = z
  .object({
    id: z.string(),
    canonical_slug: z.string().optional().nullable(),
    expiration_date: z.string().optional().nullable(),
    supported_parameters: z.array(z.string()).optional(),
    pricing: z
      .object({ prompt: Price, completion: Price, request: Price, internal_reasoning: Price })
      .passthrough()
      .optional(),
  })
  .passthrough();
export type CatalogEntry = z.infer<typeof CatalogEntrySchema>;

/** Parameters every request sends (`provider.require_parameters` makes them mandatory). */
const REQUIRED = ["response_format", "structured_outputs", "max_tokens"] as const;

export interface ModelAvailability {
  modelId: string;
  status: "available" | "missing" | "deprecated" | "unsuitable";
  detail: string | null;
  /** Live prices (USD per token), when listed. */
  live: { prompt: number; completion: number; internalReasoning: number } | null;
  /** The live price is above the configured one: estimates use the live price. */
  priceRose: boolean;
}

export async function fetchCatalog(fetchImpl: typeof fetch = fetch, timeoutMs = 15_000): Promise<CatalogEntry[]> {
  const res = await fetchImpl(CATALOG_URL, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`OpenRouter catalog: HTTP ${res.status}`);
  const body = z.object({ data: z.array(z.unknown()) }).parse(await res.json());
  // Skip entries that don't parse instead of failing the whole catalog.
  return body.data.flatMap((e) => {
    const parsed = CatalogEntrySchema.safeParse(e);
    return parsed.success ? [parsed.data] : [];
  });
}

const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

export function assessModel(model: ModelConfig, entry: CatalogEntry | undefined): ModelAvailability {
  if (!entry) return { modelId: model.id, status: "missing", detail: "not in the OpenRouter catalog", live: null, priceRose: false };
  const live = { prompt: num(entry.pricing?.prompt), completion: num(entry.pricing?.completion), internalReasoning: num(entry.pricing?.internal_reasoning) };
  const priceRose =
    live.prompt > model.pricing.prompt || live.completion > model.pricing.completion || live.internalReasoning > (model.pricing.internalReasoning ?? 0);
  if (entry.expiration_date) return { modelId: model.id, status: "deprecated", detail: `deprecated, expires ${entry.expiration_date}`, live, priceRose };
  const params = new Set(entry.supported_parameters ?? []);
  const needed: string[] = [...REQUIRED];
  if (model.reasoning.supported) needed.push("reasoning");
  const missing = needed.filter((p) => !params.has(p));
  if (missing.length > 0) return { modelId: model.id, status: "unsuitable", detail: `no ${missing.join(", ")}`, live, priceRose };
  return { modelId: model.id, status: "available", detail: priceRose ? "price rose since the configuration snapshot" : null, live, priceRose };
}

export function assessCatalog(models: readonly ModelConfig[], catalog: readonly CatalogEntry[]): Map<string, ModelAvailability> {
  const byId = new Map(catalog.map((e) => [e.id, e]));
  return new Map(models.map((m) => [m.id, assessModel(m, byId.get(m.id))]));
}

/** The model with the higher of the configured and live prices (estimates and reservations stay conservative). */
export function withLivePrices(model: ModelConfig, availability: ModelAvailability | undefined): ModelConfig {
  if (!availability?.live || !availability.priceRose) return model;
  const { live } = availability;
  return {
    ...model,
    pricing: {
      ...model.pricing,
      prompt: Math.max(model.pricing.prompt, live.prompt),
      completion: Math.max(model.pricing.completion, live.completion),
      ...(live.internalReasoning > 0 || model.pricing.internalReasoning !== undefined
        ? { internalReasoning: Math.max(model.pricing.internalReasoning ?? 0, live.internalReasoning) }
        : {}),
    },
  };
}
