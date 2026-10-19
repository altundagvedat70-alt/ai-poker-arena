import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockOpenRouter, type Behavior, type MockOpenRouter } from "@arena/mock-openrouter";
import type { AgentView } from "@arena/protocol";
import { AgentTelemetry, BudgetManager, ModelRegistry, OpenRouterClient, PokerAgent, buildUserMessage, reasoningText } from "../src";
import models from "../../../config/models.json";

const KEY = "fake-test-key-0000";
const registry = ModelRegistry.fromJson(models);
const model = registry.get("anthropic/claude-haiku-5.5");

const view: AgentView = {
  handNo: 7,
  smallBlind: 50,
  bigBlind: 100,
  street: "turn",
  board: ["Kc", "Qs", "7h", "2d"],
  pots: [{ amount: 2300, eligibleSeats: [1, 2, 4, 5] }],
  you: { seat: 4, position: "CO", stack: 8450, streetBet: 0, holeCards: ["Ah", "Qd"] },
  seats: [
    { seat: 1, position: "BTN", stack: 11200, streetBet: 600, status: "active" },
    { seat: 2, position: "SB", stack: 0, streetBet: 0, status: "folded" },
    { seat: 5, position: "BB", stack: 4100, streetBet: 0, status: "active" },
  ],
  history: [
    { street: "preflop", board: [], actions: [{ seat: 4, action: "raise", streetBet: 250, allIn: false }] },
    { street: "flop", board: ["Kc", "Qs", "7h"], actions: [{ seat: 4, action: "bet", streetBet: 400, allIn: false }] },
    { street: "turn", board: ["Kc", "Qs", "7h", "2d"], actions: [{ seat: 1, action: "bet", streetBet: 600, allIn: false }] },
  ],
  legal: { seat: 4, toCall: 600, canFold: true, canCheck: false, call: { amount: 600, allIn: false }, bet: null, raise: { min: 1200, max: 8450 } },
};
const ctx = { tableId: "t", handId: "h", seat: 4, stateVersion: 1, turnId: "h:1" };

let mock: MockOpenRouter;
beforeAll(async () => {
  mock = await startMockOpenRouter({ apiKey: KEY, costPerRequest: 0.00012 });
});
afterAll(() => mock.close());

function agent(opts: { timeoutMs?: number; budget?: BudgetManager; key?: string } = {}) {
  const telemetry = new AgentTelemetry();
  const budget = opts.budget ?? new BudgetManager({ totalUsd: 5, maxPerDecisionUsd: 0.02 });
  const client = new OpenRouterClient({ apiKey: opts.key ?? KEY, baseUrl: mock.url });
  return { a: new PokerAgent("agent-anthropic", model, { client, budget, telemetry, timeoutMs: opts.timeoutMs ?? 3_000, dataCollection: "deny", sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))) }), telemetry, budget };
}

function script(...behaviors: Behavior[]) {
  const start = mock.requests.length;
  mock.setBehavior((r) => behaviors[Math.min(r.n - start - 1, behaviors.length - 1)]!);
}

describe("PokerAgent", () => {
  it("sends the exact model, strict JSON schema, provider filter and excluded reasoning", async () => {
    script({ kind: "legal", style: "passive" });
    const { a } = agent();
    const d = await a.decide(view, ctx);
    expect(d.source).toBe("model");
    const req = mock.requests.at(-1)!.body;
    expect(req.model).toBe("anthropic/claude-haiku-5.5");
    expect(req.response_format).toMatchObject({ type: "json_schema", json_schema: { name: "poker_action", strict: true } });
    expect(req.provider).toEqual({ require_parameters: true, allow_fallbacks: true, data_collection: "deny" });
    expect(req.reasoning).toEqual({ exclude: false }); // reasoning text is returned for owner review
    expect(req.plugins).toEqual([{ id: "response-healing" }]);
    expect(req).not.toHaveProperty("models"); // no model-level fallbacks
    expect(d.record).toMatchObject({ attempts: 1, reportedCostUsd: 0.00012, rated: true, provider: "MockProvider" });
  });

  it("sends a reasoning token budget, and only for the model configured with one", async () => {
    const qwen = registry.get("qwen/qwen3.8-flash");
    expect(qwen.reasoning).toMatchObject({ supported: true, effort: null, maxTokens: 512 });
    // The other five keep the provider's default reasoning (no effort, no budget).
    for (const m of registry.defaultSeats().filter((m) => m.id !== qwen.id)) expect(m.reasoning.maxTokens).toBeUndefined();
    script({ kind: "legal", style: "passive" });
    const client = new OpenRouterClient({ apiKey: KEY, baseUrl: mock.url });
    const deps = { client, budget: new BudgetManager({ totalUsd: 5, maxPerDecisionUsd: 0.02 }), telemetry: new AgentTelemetry(), timeoutMs: 3_000, dataCollection: "deny" as const };
    await new PokerAgent("agent-qwen", qwen, deps).decide(view, ctx);
    expect(mock.requests.at(-1)!.body.reasoning).toEqual({ exclude: false, max_tokens: 512 });
  });

  it("rejects a model configured with both a reasoning effort and a budget", () => {
    const bad = structuredClone(models) as { models: { reasoning: Record<string, unknown> }[] };
    bad.models[0]!.reasoning = { supported: true, effort: "low", maxTokens: 256 };
    expect(() => ModelRegistry.fromJson(bad)).toThrow(/effort or reasoning.maxTokens/);
  });

  it("records the reasoning text a provider returns, and the public rationale", async () => {
    script({ kind: "legal", style: "passive" });
    const d = await agent().a.decide(view, ctx);
    expect(d.record.reasoningText).toMatch(/Practice stand-in/);
    expect(d.record.publicRationale).toMatch(/^Practice stand-in \(passive\)/);
  });

  it("reads reasoning from reasoning_details (text or summary) and skips encrypted parts", () => {
    expect(reasoningText({ reasoning_details: [{ type: "reasoning.encrypted", data: "xx" }, { type: "reasoning.summary", summary: "Weak hand; fold." }] })).toBe("Weak hand; fold.");
    expect(reasoningText({ reasoning: "  Pot odds are good.  " })).toBe("Pot odds are good.");
    expect(reasoningText({ reasoning_details: [{ type: "reasoning.encrypted", data: "xx" }] })).toBeNull();
    expect(reasoningText(undefined)).toBeNull();
  });

  it("accepts fenced JSON", async () => {
    script({ kind: "fenced" });
    const d = await agent().a.decide(view, ctx);
    expect(d.source).toBe("model");
  });

  it("repairs invalid JSON once, then plays the repaired answer", async () => {
    script({ kind: "invalid_json" }, { kind: "legal", style: "passive" });
    const d = await agent().a.decide(view, ctx);
    expect(d).toMatchObject({ source: "model", record: { attempts: 2 } });
    const repair = mock.requests.at(-1)!.body.messages;
    expect(repair.at(-1)!.content).toMatch(/not usable: invalid_json/);
    expect(repair.at(-1)!.content).toContain("call 600");
  });

  it("falls back after an illegal answer and a failed repair", async () => {
    script({ kind: "illegal" });
    const d = await agent().a.decide(view, ctx);
    expect(d).toMatchObject({ source: "fallback_invalid", intent: { kind: "fold" }, record: { errorClass: "illegal", attempts: 2 } });
  });

  it("clamps an out-of-range raise and marks it corrected", async () => {
    script({ kind: "out_of_range" });
    const d = await agent().a.decide(view, ctx);
    expect(d).toMatchObject({ source: "corrected", intent: { kind: "raise", amount: 1200 } });
  });

  it("recovers from a timeout with a legal fallback inside the deadline", async () => {
    script({ kind: "slow", delayMs: 2_000 });
    const t0 = performance.now();
    const d = await agent({ timeoutMs: 300 }).a.decide(view, ctx);
    expect(performance.now() - t0).toBeLessThan(800);
    expect(d).toMatchObject({ source: "fallback_timeout", intent: { kind: "fold" }, record: { errorClass: "timeout" } });
  });

  it("retries a 429 with Retry-After, and a 502, once each", async () => {
    script({ kind: "status", status: 429, retryAfterSec: 0 }, { kind: "legal", style: "passive" });
    expect(await agent().a.decide(view, ctx)).toMatchObject({ source: "model", record: { attempts: 2 } });
    script({ kind: "status", status: 502 }, { kind: "legal", style: "passive" });
    expect(await agent().a.decide(view, ctx)).toMatchObject({ source: "model", record: { attempts: 2 } });
  });

  it("gives up on repeated transient failures with a fallback", async () => {
    script({ kind: "status", status: 503 });
    const d = await agent().a.decide(view, ctx);
    expect(d).toMatchObject({ source: "fallback_error", record: { errorClass: "provider_unavailable" } });
    expect(d.record.attempts).toBeLessThanOrEqual(3);
  });

  it("treats 402, 401 and 403 as fatal for the operator", async () => {
    for (const status of [402, 403]) {
      script({ kind: "status", status });
      expect(await agent().a.decide(view, ctx)).toMatchObject({ fatal: true, source: "fallback_error" });
    }
    script({ kind: "legal" });
    expect(await agent({ key: "wrong-key" }).a.decide(view, ctx)).toMatchObject({ fatal: true, record: { errorClass: "unauthorized" } });
  });

  it("handles an error object inside a 200 response", async () => {
    script({ kind: "error_in_body", code: 502 });
    const d = await agent().a.decide(view, ctx);
    expect(d.source).toMatch(/^fallback_/);
  });

  it("detects a reply cut off by max_tokens", async () => {
    script({ kind: "truncated" });
    const d = await agent().a.decide(view, ctx);
    expect(d).toMatchObject({ source: "fallback_invalid", record: { errorClass: "truncated" } });
  });

  it("flags a different served model as unrated but still plays its legal answer", async () => {
    script({ kind: "mismatch", servedModel: "some/other-model" });
    const d = await agent().a.decide(view, ctx);
    expect(d).toMatchObject({ source: "model", record: { errorClass: "model_mismatch", rated: false, servedModel: "some/other-model" } });
  });

  it("settles with an estimate when no cost is reported", async () => {
    script({ kind: "no_cost" });
    const { a, budget } = agent();
    const d = await a.decide(view, ctx);
    expect(d.record.reportedCostUsd).toBeNull();
    expect(d.record.estimatedCostUsd).toBeGreaterThan(0);
    expect(budget.snapshot().unreportedUsd).toBeCloseTo(d.record.estimatedCostUsd!, 12);
  });

  it("makes no request when the budget cannot cover the estimate", async () => {
    script({ kind: "legal" });
    const before = mock.requests.length;
    const d = await agent({ budget: new BudgetManager({ totalUsd: 0.0001, maxPerDecisionUsd: 0.02 }) }).a.decide(view, ctx);
    expect(d).toMatchObject({ source: "fallback_budget", intent: { kind: "fold" }, record: { errorClass: "budget", attempts: 0 } });
    expect(mock.requests.length).toBe(before);
  });

  it("never throws, whatever the reply", async () => {
    for (const content of ["null", "[]", "{}", "{\"action\":null}", "\u0000", "x".repeat(100_000), '{"action":"call","amount":null,"public_rationale":7}']) {
      script({ kind: "content", content });
      const d = await agent().a.decide(view, ctx);
      expect(["call", "fold"]).toContain(d.intent.kind);
    }
  });
});

describe("OpenRouterClient", () => {
  it("never exposes the API key through inspection, JSON or errors", async () => {
    const client = new OpenRouterClient({ apiKey: KEY, baseUrl: "http://127.0.0.1:1/api/v1" });
    expect(inspect(client)).not.toContain(KEY);
    expect(JSON.stringify(client)).not.toContain(KEY);
    const r = await client.chat({ model: "m", messages: [], max_tokens: 1 }, AbortSignal.timeout(2_000));
    expect(r).toMatchObject({ ok: false, errorClass: "network" });
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it("refuses to start without a key", () => {
    expect(() => new OpenRouterClient({ apiKey: "" })).toThrow(/missing/);
  });
});

describe("prompt", () => {
  it("contains the seat's own cards, public information and the legal set, and nothing identifying opponents", () => {
    const text = buildUserMessage(view);
    expect(text).toContain("Hole: Ah Qd");
    expect(text).toContain("Board: Kc Qs 7h 2d");
    expect(text).toContain("LEGAL: fold | call 600 | raise to [1,200 … 8,450] | all_in");
    expect(text).toMatchInlineSnapshot(`
      "HAND #7  Blinds 50/100  Table: 6-max NLHE  Street: TURN
      You: Seat 4 (CO)  Stack 8,450  Street bet 0  Hole: Ah Qd
      Board: Kc Qs 7h 2d
      Pots: main 2,300
      Opponents:
        Seat 1 BTN stack  11,200  street bet 600  active
        Seat 2 SB  stack       0  street bet 0  folded
        Seat 5 BB  stack   4,100  street bet 0  active
      Action this hand:
        PREFLOP: S4 raise to 250
        FLOP Kc Qs 7h: S4 bet 400
        TURN Kc Qs 7h 2d: S1 bet 600
      To call: 600
      LEGAL: fold | call 600 | raise to [1,200 … 8,450] | all_in"
    `);
  });
});
