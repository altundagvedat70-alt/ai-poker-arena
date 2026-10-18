import { createHash } from "node:crypto";
import { LineupSettingsSchema, type LineupSettings } from "@arena/protocol";
import { withLivePrices, type ModelAvailability } from "./catalog";
import { maxRequestCostUsd, type ModelConfig, type ModelRegistry, type SeatSetting } from "./registry";

/*
 * The AI lineup: which model plays each of the six seats, with its reasoning
 * effort and output budget, plus the table-wide decision timeout and the
 * per-decision cost cap. The owner edits it between games; a session takes a
 * resolved, frozen copy when it starts, and a live quote is bound to the
 * lineup's hash.
 */

export const SEATS = 6;

/** Safe ranges for owner-editable settings. */
export const LINEUP_LIMITS = {
  decisionTimeoutMs: { min: 10_000, max: 90_000 },
  maxPerDecisionUsd: { min: 0.005, max: 0.25 },
  maxTokens: { min: 256, max: 4096 },
} as const;

export { LineupSettingsSchema, type LineupSettings };

export interface ResolvedLineup {
  settings: LineupSettings;
  /** Seat i plays seats[i]: the model with this lineup's effort, budget and (if higher) live prices. */
  seats: readonly ModelConfig[];
  decisionTimeoutMs: number;
  maxPerDecisionUsd: number;
  /** Identifies the resolved lineup (models, settings and prices). A live quote is bound to it. */
  hash: string;
}

export interface LineupIssue {
  seat: number | null;
  level: "error" | "warning";
  message: string;
}

export function lineupFromPreset(registry: ModelRegistry, name: string): LineupSettings {
  const preset = registry.presets[name];
  if (!preset) throw new Error(`Unknown preset ${name}`);
  return { preset: name, seats: preset.seats.map((s) => ({ ...s })), decisionTimeoutMs: preset.decisionTimeoutMs, maxPerDecisionUsd: preset.maxPerDecisionUsd };
}

/** The lineup a fresh arena starts with: the default preset, or the first six models. */
export function defaultLineup(registry: ModelRegistry): LineupSettings {
  if (registry.defaultPreset) return lineupFromPreset(registry, registry.defaultPreset);
  return { preset: null, seats: registry.defaultSeats().map((m) => ({ modelId: m.id })), decisionTimeoutMs: 30_000, maxPerDecisionUsd: 0.02 };
}

/** A seat's model with the seat's settings applied. Throws on a setting the model does not allow. */
export function applySeatSetting(model: ModelConfig, setting: SeatSetting): ModelConfig {
  let reasoning = model.reasoning;
  if (setting.effort !== undefined) {
    // An effort replaces any configured reasoning token budget (OpenRouter takes one or the other).
    const { maxTokens: _budget, ...base } = model.reasoning;
    if (!model.reasoning.supported) {
      if (setting.effort !== null) throw new Error(`${model.label} does not take a reasoning effort`);
    } else if (setting.effort === null) {
      reasoning = { ...base, effort: null };
    } else {
      if (!model.reasoning.efforts.includes(setting.effort)) {
        throw new Error(`${model.label} does not accept effort "${setting.effort}" (catalog: ${model.reasoning.efforts.join(", ") || "none"})`);
      }
      reasoning = { ...base, effort: setting.effort };
    }
  }
  let maxTokens = model.maxTokens;
  if (setting.maxTokens !== undefined) {
    const ceiling = Math.min(model.maxTokensCeiling ?? model.maxTokens, LINEUP_LIMITS.maxTokens.max);
    if (setting.maxTokens < LINEUP_LIMITS.maxTokens.min || setting.maxTokens > ceiling) {
      throw new Error(`${model.label}: max output tokens must be ${LINEUP_LIMITS.maxTokens.min} to ${ceiling}`);
    }
    maxTokens = setting.maxTokens;
  }
  if (reasoning.maxTokens !== undefined && reasoning.maxTokens >= maxTokens) throw new Error(`${model.label}: the reasoning budget must be below max output tokens`);
  return { ...model, reasoning, maxTokens };
}

function hashOf(seats: readonly ModelConfig[], decisionTimeoutMs: number, maxPerDecisionUsd: number): string {
  const canonical = JSON.stringify({
    seats: seats.map((m) => ({ id: m.id, effort: m.reasoning.effort, budget: m.reasoning.maxTokens ?? null, maxTokens: m.maxTokens, pricing: m.pricing })),
    decisionTimeoutMs,
    maxPerDecisionUsd,
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/**
 * Check and resolve a lineup. Errors make it unusable (for live play only,
 * when they concern availability or cost); warnings are shown to the owner.
 * `promptTokens` is the conservative prompt size used for cost checks.
 */
export function resolveLineup(
  registry: ModelRegistry,
  input: unknown,
  opts: { promptTokens: number; availability?: ReadonlyMap<string, ModelAvailability> },
): { lineup: ResolvedLineup | null; issues: LineupIssue[]; liveReady: boolean } {
  const issues: LineupIssue[] = [];
  const parsed = LineupSettingsSchema.safeParse(input);
  if (!parsed.success) return { lineup: null, issues: [{ seat: null, level: "error", message: "invalid lineup settings" }], liveReady: false };
  const settings = parsed.data;
  const { decisionTimeoutMs: t, maxPerDecisionUsd: cap } = settings;
  if (t < LINEUP_LIMITS.decisionTimeoutMs.min || t > LINEUP_LIMITS.decisionTimeoutMs.max) {
    issues.push({ seat: null, level: "error", message: `decision timeout must be ${LINEUP_LIMITS.decisionTimeoutMs.min / 1000} to ${LINEUP_LIMITS.decisionTimeoutMs.max / 1000} s` });
  }
  if (!(cap >= LINEUP_LIMITS.maxPerDecisionUsd.min && cap <= LINEUP_LIMITS.maxPerDecisionUsd.max)) {
    issues.push({ seat: null, level: "error", message: `per-decision cap must be $${LINEUP_LIMITS.maxPerDecisionUsd.min} to $${LINEUP_LIMITS.maxPerDecisionUsd.max}` });
  }
  const seats: ModelConfig[] = [];
  let liveBlocked = false;
  settings.seats.forEach((setting, seat) => {
    if (!registry.has(setting.modelId)) {
      issues.push({ seat, level: "error", message: `${setting.modelId} is not a configured model` });
      return;
    }
    let model: ModelConfig;
    try {
      model = applySeatSetting(registry.get(setting.modelId), setting);
    } catch (error) {
      issues.push({ seat, level: "error", message: (error as Error).message });
      return;
    }
    const availability = opts.availability?.get(model.id);
    if (availability && availability.status !== "available") {
      issues.push({ seat, level: "warning", message: `${model.label}: ${availability.detail ?? availability.status}; practice only` });
      liveBlocked = true;
    }
    if (availability?.priceRose) issues.push({ seat, level: "warning", message: `${model.label}: the live price is higher than configured; estimates use it` });
    model = withLivePrices(model, availability);
    const worst = maxRequestCostUsd(model, opts.promptTokens);
    if (worst > cap) {
      issues.push({ seat, level: "warning", message: `${model.label}: one request could cost $${worst.toFixed(4)}, above the $${cap} per-decision cap; lower max tokens or raise the cap (practice only until then)` });
      liveBlocked = true;
    }
    const slow = model.reasoning.mandatory || (model.reasoning.effort !== null && model.reasoning.effort !== "none" && model.reasoning.effort !== "minimal");
    const heavy = model.reasoning.effort === "high" || model.reasoning.effort === "xhigh" || model.reasoning.effort === "max" || (model.reasoning.effort === null && model.reasoning.mandatory);
    if (heavy && t < 45_000) issues.push({ seat, level: "warning", message: `${model.label}: heavy reasoning with a ${t / 1000} s timeout may fall back to check/fold; allow 45 s or more` });
    else if (slow && t < 20_000) issues.push({ seat, level: "warning", message: `${model.label} always reasons; a ${t / 1000} s timeout is tight` });
    seats.push(model);
  });
  if (issues.some((i) => i.level === "error") || seats.length !== SEATS) return { lineup: null, issues, liveReady: false };
  const frozen = Object.freeze(seats.map((m) => Object.freeze(structuredClone(m)))) as readonly ModelConfig[];
  return {
    lineup: Object.freeze({ settings: structuredClone(settings), seats: frozen, decisionTimeoutMs: t, maxPerDecisionUsd: cap, hash: hashOf(frozen, t, cap) }),
    issues,
    liveReady: !liveBlocked,
  };
}
