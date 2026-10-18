import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BudgetManager, ModelRegistry, applySeatSetting, estimatePromptTokens, maxRequestCostUsd } from "../src";
import models from "../../../config/models.json";

describe("BudgetManager", () => {
  it("refuses a request whose estimate exceeds the per-decision cap", () => {
    const b = new BudgetManager({ totalUsd: 5, maxPerDecisionUsd: 0.02 });
    expect(b.reserve("m", 0.021)).toMatchObject({ ok: false, reason: "exceeds_per_decision_cap" });
    expect(b.reserve("m", 0.02)).toMatchObject({ ok: true });
  });

  it("caps a whole decision: earlier attempts count toward the per-decision limit", () => {
    const b = new BudgetManager({ totalUsd: 5, maxPerDecisionUsd: 0.02 });
    expect(b.reserve("m", 0.008, 0)).toMatchObject({ ok: true });
    expect(b.reserve("m", 0.008, 0.008)).toMatchObject({ ok: true });
    expect(b.reserve("m", 0.008, 0.016)).toMatchObject({ ok: false, reason: "exceeds_per_decision_cap" });
  });

  it("applies long-context price overrides only to long prompts", () => {
    const registry = ModelRegistry.fromJson(models);
    const haiku = registry.get("anthropic/claude-haiku-5.5");
    expect(maxRequestCostUsd(haiku, 1_000)).toBeCloseTo(1_000 * 1e-7 + 4096 * 5e-7, 12);
    expect(maxRequestCostUsd(haiku, 150_000)).toBeCloseTo(150_000 * 5e-7 + 4096 * 2.5e-6, 12);
  });

  it("refuses when the remaining budget, net of open reservations, cannot cover the estimate", () => {
    const b = new BudgetManager({ totalUsd: 0.05, maxPerDecisionUsd: 0.02 });
    const r1 = b.reserve("m", 0.02);
    const r2 = b.reserve("m", 0.02);
    expect(r1.ok && r2.ok).toBe(true);
    expect(b.reserve("m", 0.02)).toMatchObject({ ok: false, reason: "insufficient_budget" });
    if (r1.ok) b.settle(r1.reservation, { reportedUsd: 0.001 });
    expect(b.reserve("m", 0.02)).toMatchObject({ ok: true });
  });

  it("settles with the reported cost, then an estimate, then the full reservation", () => {
    const b = new BudgetManager({ totalUsd: 1, maxPerDecisionUsd: 0.02 });
    const take = () => {
      const r = b.reserve("m", 0.01);
      if (!r.ok) throw new Error("refused");
      return r.reservation;
    };
    expect(b.settle(take(), { reportedUsd: 0.0007, estimatedUsd: 0.002 })).toBe(0.0007);
    expect(b.settle(take(), { reportedUsd: null, estimatedUsd: 0.002 })).toBe(0.002);
    expect(b.settle(take(), {})).toBe(0.01); // no response at all: assume billed
    const s = b.snapshot();
    expect(s.spentUsd).toBeCloseTo(0.0127, 10);
    expect(s.reportedUsd).toBeCloseTo(0.0007, 10);
    expect(s.unreportedUsd).toBeCloseTo(0.012, 10);
    expect(s.reservedTotalUsd).toBeCloseTo(0.03, 10);
    expect(s.remainingUsd).toBeCloseTo(1 - 0.0127, 10);
    expect(s.overrunUsd).toBe(0);
  });

  it("records an overrun when a request costs more than its reservation", () => {
    const b = new BudgetManager({ totalUsd: 1, maxPerDecisionUsd: 0.02 });
    const r = b.reserve("m", 0.001);
    if (r.ok) b.settle(r.reservation, { reportedUsd: 0.0015 });
    expect(b.snapshot().overrunUsd).toBeCloseTo(0.0005, 12);
  });

  it("keeps exact totals: fifteen $0.004 requests fill a $0.06 budget exactly", () => {
    const b = new BudgetManager({ totalUsd: 0.06, maxPerDecisionUsd: 0.02 });
    for (let i = 0; i < 15; i++) {
      const r = b.reserve("m", 0.004);
      expect(r.ok).toBe(true);
      if (r.ok) b.settle(r.reservation, { reportedUsd: 0.004 });
    }
    expect(b.snapshot().spentUsd).toBe(0.06);
    expect(b.reserve("m", 0.000000001)).toMatchObject({ ok: false, reason: "insufficient_budget" });
  });

  it("applies a session cap on top of the ledger total, and still charges the ledger", () => {
    const b = new BudgetManager({ totalUsd: 5, maxPerDecisionUsd: 0.02, sessionCapUsd: 0.05 });
    for (let i = 0; i < 2; i++) {
      const r = b.reserve("m", 0.02);
      expect(r.ok).toBe(true);
      if (r.ok) b.settle(r.reservation, { reportedUsd: 0.02 });
    }
    const held = b.reserve("m", 0.008);
    expect(held.ok).toBe(true);
    // $0.04 spent + $0.008 held leaves $0.002 under the $0.05 session cap.
    expect(b.reserve("m", 0.003)).toMatchObject({ ok: false, reason: "insufficient_budget" });
    expect(b.reserve("m", 0.002).ok).toBe(true);
    expect(b.snapshot()).toMatchObject({ totalUsd: 5, spentUsd: 0.04 });
  });

  it("never lets settled spending exceed the total when reservations are honoured", () => {
    const b = new BudgetManager({ totalUsd: 0.1, maxPerDecisionUsd: 0.02 });
    let refused = 0;
    for (let i = 0; i < 1000; i++) {
      const r = b.reserve("m", 0.003 + (i % 7) * 0.002);
      if (!r.ok) {
        refused++;
        continue;
      }
      b.settle(r.reservation, { reportedUsd: r.reservation.amountUsd * 0.3 });
    }
    expect(refused).toBeGreaterThan(0);
    expect(b.snapshot().spentUsd).toBeLessThanOrEqual(0.1);
  });

  it("persists spending across processes and refuses a changed total", () => {
    const dir = mkdtempSync(join(tmpdir(), "arena-budget-"));
    const ledgerPath = join(dir, "ledger.json");
    try {
      const a = new BudgetManager({ totalUsd: 5, maxPerDecisionUsd: 0.02, ledgerPath });
      const r = a.reserve("m", 0.01);
      if (r.ok) a.settle(r.reservation, { reportedUsd: 0.004 });
      const b = new BudgetManager({ totalUsd: 5, maxPerDecisionUsd: 0.02, ledgerPath });
      expect(b.snapshot().spentUsd).toBeCloseTo(0.004, 10);
      expect(() => new BudgetManager({ totalUsd: 10, maxPerDecisionUsd: 0.02, ledgerPath })).toThrow(/created for \$5/);
      expect(JSON.parse(readFileSync(ledgerPath, "utf8"))).not.toHaveProperty("apiKey");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a seeded ledger (deploy/scripts/seed-ledger.sh) counts its historical spending once and keeps its seed marker", () => {
    const dir = mkdtempSync(join(tmpdir(), "seed-"));
    const ledgerPath = join(dir, "ledger.json");
    try {
      const seeded = {
        version: 2,
        totalNano: 5_000_000_000,
        spentNano: 83_802_666,
        reportedNano: 48_408_449,
        unreportedNano: 35_394_217,
        reservedTotalNano: 619_627_344,
        overrunNano: 0,
        requests: 277,
        refused: 0,
        updatedAt: "2026-10-17T22:47:26.915Z",
        seed: { sourceSha256: "e1ad6086", seededAt: "2026-10-18T09:00:00Z", spentNanoAtSeed: 83_802_666, requestsAtSeed: 277 },
      };
      writeFileSync(ledgerPath, JSON.stringify(seeded));
      const a = new BudgetManager({ totalUsd: 5, maxPerDecisionUsd: 0.02, ledgerPath });
      expect(a.snapshot()).toMatchObject({ spentUsd: 0.083802666, requests: 277 });
      expect(a.remainingUsd).toBeCloseTo(5 - 0.083802666, 9);
      const r = a.reserve("m", 0.01);
      if (r.ok) a.settle(r.reservation, { reportedUsd: 0.001 });
      const after = JSON.parse(readFileSync(ledgerPath, "utf8"));
      expect(after.spentNano).toBe(83_802_666 + 1_000_000);
      expect(after.requests).toBe(278);
      expect(after.seed).toEqual(seeded.seed); // the marker survives, so a re-seed stays a no-op
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("every preset seat's worst-case request fits that preset's per-decision cap (Budget: the original $0.02)", () => {
    const registry = ModelRegistry.fromJson(models);
    const promptTokens = estimatePromptTokens([{ content: "x".repeat(4_000) }, { content: "x".repeat(2_000) }]);
    expect(registry.presets.budget!.maxPerDecisionUsd).toBe(0.02);
    for (const [name, preset] of Object.entries(registry.presets)) {
      for (const seat of preset.seats) {
        const m = applySeatSetting(registry.get(seat.modelId), seat);
        expect(maxRequestCostUsd(m, promptTokens), `${name}: ${m.id}`).toBeLessThan(preset.maxPerDecisionUsd);
      }
    }
  });
});
