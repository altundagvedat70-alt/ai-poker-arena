import { ACTION_JSON_SCHEMA, promptSpec } from "@arena/ai";
import { digest,ExperimentConfigSchema,type ExperimentConfig } from "../src/benchmark/plan";
import { benchmarkConfig } from "./benchmark-helpers";
export function headsUpConfig(championship?:ExperimentConfig["championship"],entrants=2,blocks=4):ExperimentConfig {
  const base=benchmarkConfig(),prompt=promptSpec(championship?.mode==="elimination"?"heads-up-elimination":"heads-up-cash");
  return ExperimentConfigSchema.parse({...base,name:"Heads-up local fixture",agents:base.agents.slice(0,entrants).map(a=>({...a,promptVersion:prompt.version,promptDigest:digest([prompt.system,ACTION_JSON_SCHEMA])})),blocks,
    rules:{...base.rules,variant:"heads-up-nlhe",smallBlind:championship?.levels[0]?.smallBlind??1,bigBlind:championship?.levels[0]?.bigBlind??2,stack:20},championship});
}
export const elimination=(format:"match"|"best-of"|"round-robin"="match",bestOf=1):NonNullable<ExperimentConfig["championship"]>=>({format,bestOf,mode:"elimination",levels:[{afterHands:0,smallBlind:1,bigBlind:2},{afterHands:2,smallBlind:2,bigBlind:4},{afterHands:4,smallBlind:4,bigBlind:8},{afterHands:6,smallBlind:16,bigBlind:32}]});
