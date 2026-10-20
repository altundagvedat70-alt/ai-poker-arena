import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDatabase, testDatabaseAvailable } from "@arena/db/testing";
import { AgentTelemetry, ModelRegistry, OpenRouterClient, PokerAgent } from "@arena/ai";
import { startMockOpenRouter } from "@arena/mock-openrouter";
import { openPaidRuntime } from "../src/accounting/PaidRuntime";
import { PostgresBudget } from "../src/accounting/PostgresBudget";
import { sampleView } from "../src/runs/shared";

const available = await testDatabaseAvailable();
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); vi.unstubAllEnvs(); });

describe.skipIf(!available)("CLI paid runtime with mock inference", () => {
  it("shares authoritative accounting, excludes a second owner, and persists standalone decisions", async () => {
    const h = await createTestDatabase(); cleanup.push(() => h.drop());
    await PostgresBudget.importLedger(h.db, { version: 2, totalNano: 5e9, spentNano: 0, reportedNano: 0, unreportedNano: 0, reservedTotalNano: 0, overrunNano: 0, requests: 0, refused: 0 });
    vi.stubEnv("DATABASE_URL", h.url); vi.stubEnv("ARENA_TABLE_KEY", "cli-runtime-test"); vi.stubEnv("ARENA_DISABLE_LIVE", "0"); vi.stubEnv("ARENA_PERSISTENCE", "on");
    const telemetry = new AgentTelemetry(), runtime = await openPaidRuntime(0.05, 0.02, telemetry); cleanup.push(() => runtime.close());
    await expect(openPaidRuntime(0.05, 0.02, new AgentTelemetry())).rejects.toThrow(/Another arena owns/);
    const mock = await startMockOpenRouter({ apiKey: "mock-only", costPerRequest: 0.0001 }); cleanup.push(() => mock.close());
    const registry = ModelRegistry.fromJson(JSON.parse(readFileSync(join(import.meta.dirname, "../../../config/models.json"), "utf8")));
    const model = registry.defaultSeats()[0]!;
    const agent = new PokerAgent("standalone", model, { client: new OpenRouterClient({ apiKey: "mock-only", baseUrl: mock.url }), budget: runtime.budget, telemetry, timeoutMs: 1000, dataCollection: "deny", beforeDispatch: runtime.ready, onInfrastructureFailure: runtime.fail });
    await agent.decide(sampleView(registry.defaultSeats()), { tableId: "sample", handId: "sample", seat: 0, stateVersion: 0, turnId: "standalone-turn" });
    await runtime.ready();
    const { rows } = await h.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM budget_requests WHERE decision_record IS NOT NULL`);
    expect(rows[0]!.n).toBe(1); expect((await PostgresBudget.accountSnapshot(h.db)).spentUsd).toBe(0.0001);
    await runtime.finalize();
    await expect(runtime.budget.reserve("mock", 0.01, 0, "after-finalize:1")).rejects.toThrow(/closed/);
  });
  it("refuses paid CLI commands when live inference is disabled", async () => {
    vi.stubEnv("ARENA_DISABLE_LIVE", "1");
    await expect(openPaidRuntime(0.05, 0.02, new AgentTelemetry())).rejects.toThrow(/enabled persistence and live authorization/);
  });
});
