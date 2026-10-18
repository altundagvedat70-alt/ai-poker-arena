import { describe, expect, it } from "vitest";
import models from "../../../config/models.json";
import {
  ModelRegistry,
  applySeatSetting,
  assessCatalog,
  defaultLineup,
  lineupFromPreset,
  maxRequestCostUsd,
  resolveLineup,
  withLivePrices,
  type CatalogEntry,
  type LineupSettings,
} from "../src";

const registry = ModelRegistry.fromJson(models);
const P = { promptTokens: 1_000 };

/** A catalog entry as OpenRouter lists it (prices are strings). */
function entry(id: string, over: Partial<CatalogEntry> = {}): CatalogEntry {
  const m = registry.get(id);
  return {
    id,
    supported_parameters: ["response_format", "structured_outputs", "max_tokens", "reasoning"],
    pricing: { prompt: String(m.pricing.prompt), completion: String(m.pricing.completion), internal_reasoning: String(m.pricing.internalReasoning ?? 0) },
    ...over,
  };
}

describe("model configuration", () => {
  it("lists only exact catalog IDs, with the requested frontier models among them", () => {
    const ids = registry.models.map((m) => m.id);
    for (const id of ["anthropic/claude-opus-5.5", "anthropic/claude-fable-5.1", "openai/gpt-6-sol", "openai/gpt-6-astra", "google/gemini-4-argon"]) expect(ids).toContain(id);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9-]+\/[a-z0-9.-]+$/); // no ~aliases, no :batch variants
  });

  it("the default table is the Budget preset: the six economical models of the first live runs", () => {
    expect(registry.defaultSeats().map((m) => m.id)).toEqual([
      "openai/gpt-6-luna",
      "anthropic/claude-haiku-5.5",
      "google/gemini-3.1-flash-lite",
      "deepseek/deepseek-v4-flash",
      "qwen/qwen3.8-flash",
      "meta-llama/llama-4-maverick",
    ]);
    expect(defaultLineup(registry)).toMatchObject({ preset: "budget", decisionTimeoutMs: 30_000, maxPerDecisionUsd: 0.02 });
  });

  it("every preset resolves, is ready for live play, and keeps each request under its per-decision cap", () => {
    for (const name of ["budget", "balanced", "frontier"]) {
      const r = resolveLineup(registry, lineupFromPreset(registry, name), P);
      expect(r.lineup, name).not.toBeNull();
      expect(r.liveReady, `${name}: ${JSON.stringify(r.issues)}`).toBe(true);
    }
  });
});

describe("seat settings", () => {
  it("accepts only the reasoning efforts the catalog lists for the model", () => {
    const opus = registry.get("anthropic/claude-opus-5.5");
    expect(applySeatSetting(opus, { modelId: opus.id, effort: "medium" }).reasoning.effort).toBe("medium");
    // Opus always reasons: "none" is not offered.
    expect(() => applySeatSetting(opus, { modelId: opus.id, effort: "none" })).toThrow(/does not accept effort "none"/);
    const deepseek = registry.get("deepseek/deepseek-v4-flash");
    expect(() => applySeatSetting(deepseek, { modelId: deepseek.id, effort: "low" })).toThrow(/xhigh, high, none/);
    const llama = registry.get("meta-llama/llama-4-maverick");
    expect(() => applySeatSetting(llama, { modelId: llama.id, effort: "low" })).toThrow(/does not take a reasoning effort/);
    expect(applySeatSetting(llama, { modelId: llama.id, effort: null }).reasoning.supported).toBe(false);
  });

  it("an effort replaces a reasoning token budget; null means the provider's default", () => {
    const qwen = registry.get("qwen/qwen3.8-flash");
    expect(qwen.reasoning.maxTokens).toBe(512);
    expect(applySeatSetting(qwen, { modelId: qwen.id }).reasoning.maxTokens).toBe(512);
    const reset = applySeatSetting(qwen, { modelId: qwen.id, effort: null }).reasoning;
    expect(reset.effort).toBeNull();
    expect(reset).not.toHaveProperty("maxTokens");
  });

  it("bounds max output tokens to 256 and the model's ceiling", () => {
    const llama = registry.get("meta-llama/llama-4-maverick");
    expect(() => applySeatSetting(llama, { modelId: llama.id, maxTokens: 2048 })).toThrow(/256 to 1024/);
    expect(() => applySeatSetting(llama, { modelId: llama.id, maxTokens: 100 })).toThrow(/256 to 1024/);
    const fable = registry.get("anthropic/claude-fable-5.1");
    expect(applySeatSetting(fable, { modelId: fable.id, maxTokens: 1024 }).maxTokens).toBe(1024);
    expect(() => applySeatSetting(fable, { modelId: fable.id, maxTokens: 8192 })).toThrow(/256 to 4096/);
  });
});

describe("lineup resolution", () => {
  const frontier = () => lineupFromPreset(registry, "frontier");

  it("refuses unknown models, out-of-range timeouts and caps", () => {
    const bad: LineupSettings = { ...frontier(), seats: frontier().seats.map((s, i) => (i === 2 ? { modelId: "openai/gpt-7-imaginary" } : s)) };
    expect(resolveLineup(registry, bad, P).issues).toContainEqual({ seat: 2, level: "error", message: "openai/gpt-7-imaginary is not a configured model" });
    expect(resolveLineup(registry, { ...frontier(), decisionTimeoutMs: 5_000 }, P).lineup).toBeNull();
    expect(resolveLineup(registry, { ...frontier(), decisionTimeoutMs: 120_000 }, P).lineup).toBeNull();
    expect(resolveLineup(registry, { ...frontier(), maxPerDecisionUsd: 1 }, P).lineup).toBeNull();
    expect(resolveLineup(registry, { ...frontier(), seats: frontier().seats.slice(0, 5) }, P).lineup).toBeNull();
  });

  it("a seat whose single request could exceed the per-decision cap is practice-only", () => {
    const r = resolveLineup(registry, { ...frontier(), maxPerDecisionUsd: 0.02 }, P);
    expect(r.lineup).not.toBeNull(); // still playable in practice
    expect(r.liveReady).toBe(false);
    expect(r.issues.some((i) => i.seat === 1 && /Claude Fable 5\.1: one request could cost .* above the \$0\.02 per-decision cap/.test(i.message))).toBe(true);
  });

  it("warns when heavy reasoning meets a short timeout", () => {
    const s = frontier();
    s.seats[0] = { modelId: "anthropic/claude-opus-5.5", effort: "high" };
    const r = resolveLineup(registry, { ...s, decisionTimeoutMs: 30_000 }, P);
    expect(r.issues).toContainEqual(expect.objectContaining({ seat: 0, level: "warning", message: expect.stringMatching(/allow 45 s or more/) }));
  });

  it("freezes the resolved lineup and gives it a hash that follows every setting", () => {
    const settings = frontier();
    const a = resolveLineup(registry, settings, P).lineup!;
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.seats)).toBe(true);
    expect(Object.isFrozen(a.seats[0])).toBe(true);
    // Editing the input afterwards does not reach the frozen copy.
    settings.seats[0] = { modelId: "openai/gpt-6-luna" };
    expect(a.seats[0]!.id).toBe("anthropic/claude-opus-5.5");
    const b = resolveLineup(registry, settings, P).lineup!;
    expect(b.hash).not.toBe(a.hash);
    expect(resolveLineup(registry, frontier(), P).lineup!.hash).toBe(a.hash);
    expect(resolveLineup(registry, { ...frontier(), decisionTimeoutMs: 61_000 }, P).lineup!.hash).not.toBe(a.hash);
  });
});

describe("catalog checks", () => {
  it("marks models missing, deprecated, unsuitable or repriced, and uses the higher price", () => {
    const fable = registry.get("anthropic/claude-fable-5.1");
    const catalog = [
      entry("anthropic/claude-opus-5.5"),
      entry("openai/gpt-6-astra", { expiration_date: "2026-12-01" }),
      entry("google/gemini-4-argon", { supported_parameters: ["response_format", "max_tokens", "reasoning"] }),
      entry(fable.id, { pricing: { prompt: "0.00002", completion: "0.0001" } }),
    ];
    const a = assessCatalog(registry.models, catalog);
    expect(a.get("anthropic/claude-opus-5.5")).toMatchObject({ status: "available", priceRose: false });
    expect(a.get("openai/gpt-6-sol")).toMatchObject({ status: "missing" });
    expect(a.get("openai/gpt-6-astra")).toMatchObject({ status: "deprecated", detail: "deprecated, expires 2026-12-01" });
    expect(a.get("google/gemini-4-argon")).toMatchObject({ status: "unsuitable", detail: "no structured_outputs" });
    expect(a.get(fable.id)).toMatchObject({ status: "available", priceRose: true });
    const repriced = withLivePrices(fable, a.get(fable.id));
    expect(repriced.pricing.completion).toBe(0.0001);
    expect(maxRequestCostUsd(repriced, 1_000)).toBeGreaterThan(maxRequestCostUsd(fable, 1_000));

    // A lineup with an unavailable model can practise but not play live.
    const r = resolveLineup(registry, lineupFromPreset(registry, "frontier"), { ...P, availability: a });
    expect(r.lineup).not.toBeNull();
    expect(r.liveReady).toBe(false);
    expect(r.issues.map((i) => i.message)).toEqual(expect.arrayContaining([expect.stringMatching(/GPT-6 Astra: deprecated.*practice only/)]));
  });
});
