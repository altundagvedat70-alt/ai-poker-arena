import { ACTION_JSON_SCHEMA, promptSpec } from "@arena/ai";
import type { RecordedRequest } from "@arena/mock-openrouter";
import { digest, ExperimentConfigSchema, type ExperimentConfig } from "../src/benchmark/plan";
import { benchmarkConfig } from "./benchmark-helpers";

export const tournamentLevels = [{ afterHands: 0, smallBlind: 1, bigBlind: 2 }, { afterHands: 3, smallBlind: 2, bigBlind: 4 }, { afterHands: 6, smallBlind: 4, bigBlind: 8 }, { afterHands: 10, smallBlind: 8, bigBlind: 16 }];
export function sitAndGoConfig(blocks = 80, overrides: Partial<ExperimentConfig> = {}, levels = tournamentLevels): ExperimentConfig {
  const base = benchmarkConfig(), prompt = promptSpec("six-max-tournament");
  return ExperimentConfigSchema.parse({ ...base, name: "Six-max sit-and-go fixture", blocks,
    agents: base.agents.map(a => ({ ...a, promptVersion: prompt.version, promptDigest: digest([prompt.system, ACTION_JSON_SCHEMA]) })),
    rules: { ...base.rules, smallBlind: levels[0]!.smallBlind, bigBlind: levels[0]!.bigBlind, stack: 20 },
    championship: { format: "sit-and-go", bestOf: 1, mode: "elimination", levels }, ...overrides });
}
/** Mock policy: shove whenever all-in is offered, otherwise the aggressive legal stand-in. Produces multi-way bust-outs. */
export const shove = { behavior: (req: RecordedRequest) => /LEGAL:[^\n]*all_in/.test(req.body.messages.at(-1)?.content ?? "")
  ? { kind: "content" as const, content: JSON.stringify({ action: "all_in", amount: null, public_rationale: "Shove." }) }
  : { kind: "legal" as const, style: "aggressive" as const } };
