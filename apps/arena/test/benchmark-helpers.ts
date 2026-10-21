import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ACTION_JSON_SCHEMA, ModelRegistry, PROMPT_VERSION, SYSTEM_PROMPT } from "@arena/ai";
import { digest, ExperimentConfigSchema, type ExperimentConfig } from "../src/benchmark/plan";
import { currentVersions } from "../src/benchmark/versions";

export const MASTER = "11".repeat(32), SEED_KEY = "22".repeat(32);
/** Six LLM entrants (the Phase 2 fixture). */
export type LlmConfig = ExperimentConfig & { agents: Extract<ExperimentConfig["agents"][number], { kind: "llm" }>[] };
export function benchmarkConfig(overrides: Partial<ExperimentConfig> = {}): LlmConfig {
  const registry = ModelRegistry.fromJson(JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../config/models.json"), "utf8")));
  return ExperimentConfigSchema.parse({ name: "Mock benchmark", agents: registry.defaultSeats().map((model,i) => ({ id: `agent-${i}`, kind: "llm", model, promptVersion: PROMPT_VERSION, promptDigest: digest([SYSTEM_PROMPT,ACTION_JSON_SCHEMA]) })),
    versions: currentVersions(), rules: { variant: "6-max-nlhe", smallBlind: 50, bigBlind: 100, stack: 10000, timeoutMs: 2000, graceMs: 1000 }, blocks: 1,
    budget: { authorizationId: "test-only", accountId: "test-benchmark", capNano: 1e9, perDecisionNano: 2e7 },
    eligibility: { policy: "strict-v1", minBlocks: 30, minHandsPerAgent: 180, corrections: "exclude-block", failures: "exclude-block", humans: "forbidden" }, inference: "local-mock", ...overrides }) as LlmConfig;
}
