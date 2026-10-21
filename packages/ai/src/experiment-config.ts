import { createHash } from "node:crypto";
import { z } from "zod";
import { ModelConfigSchema } from "./registry";
import { PROMPT_VERSION, SYSTEM_PROMPT, ACTION_JSON_SCHEMA, promptSpec } from "./prompt";

export const canonical = (value: unknown): string => JSON.stringify(value, (_k, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v);
export const digest = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");
const nano = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const AgentIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const LlmAgentSchema = z.object({ id: AgentIdSchema, kind: z.literal("llm"), model: ModelConfigSchema,
  promptVersion: z.string(), promptDigest: z.string().length(64) }).strict();
/** A locally executed policy (no provider, no prompt). Only the Hunter baseline exists; a hybrid kind is not defined yet. */
export const HUNTER_POLICY_VERSIONS = ["hunter-baseline-v1"] as const;
const LocalAgentSchema = z.object({ id: AgentIdSchema, kind: z.literal("local"),
  policy: z.object({ name: z.literal("hunter"), version: z.enum(HUNTER_POLICY_VERSIONS),
    parameters: z.object({ pushFoldBb: z.number().int().min(3).max(30), betFraction: z.number().min(0.25).max(1.5), style: z.enum(["tight", "standard", "loose"]) }).strict() }).strict() }).strict();
export const ExperimentConfigSchema = z.object({
  name: z.string().min(1).max(200),
  agents: z.array(z.discriminatedUnion("kind", [LlmAgentSchema, LocalAgentSchema])).min(2).max(16),
  versions: z.object({ engineId: z.string().min(1), engineDigest: z.string().length(64), applicationCommit: z.string().regex(/^[0-9a-f]{40}$/), applicationDigest: z.string().length(64), node: z.string().min(1) }).strict(),
  rules: z.object({ variant: z.enum(["6-max-nlhe","heads-up-nlhe"]), smallBlind: nano, bigBlind: nano, stack: nano, timeoutMs: z.number().int().min(100).max(120000), graceMs: z.number().int().min(0).max(30000) }).strict(),
  blocks: z.number().int().min(1).max(10000),
  budget: z.object({ authorizationId: z.string().min(1).max(200), accountId: z.string().min(1).max(200), capNano: nano, perDecisionNano: nano }).strict(),
  eligibility: z.object({ policy: z.literal("strict-v1"), minBlocks: z.number().int().min(30), minHandsPerAgent: z.number().int().min(180), corrections: z.literal("exclude-block"), failures: z.literal("exclude-block"), humans: z.literal("forbidden") }).strict(),
  inference: z.literal("local-mock"),
  championship: z.object({ format: z.enum(["match","best-of","round-robin","sit-and-go"]), bestOf: z.number().int().min(1).max(15).refine(n => n%2===1,"bestOf must be odd"),
    mode: z.enum(["cash","elimination"]),
    levels: z.array(z.object({ afterHands:z.number().int().nonnegative(),smallBlind:nano,bigBlind:nano }).strict()).min(1).max(100),
  }).strict().optional(),
}).strict().superRefine((c, ctx) => {
  if (new Set(c.agents.map(a => a.id)).size !== c.agents.length) ctx.addIssue({ code: "custom", message: "Agent IDs must be unique" });
  const hu=c.rules.variant==="heads-up-nlhe", championship=c.championship;
  const sitAndGo=championship?.format==="sit-and-go";
  if ((!hu && (c.agents.length!==6 || (championship && !sitAndGo))) || (hu && (sitAndGo || (!championship && c.agents.length!==2))) || (championship && !sitAndGo && championship.format!=="round-robin" && c.agents.length!==2)) ctx.addIssue({code:"custom",message:"Invalid player count or championship format"});
  if (sitAndGo && (championship.bestOf!==1 || championship.mode!=="elimination")) ctx.addIssue({code:"custom",message:"A sit-and-go is one six-entrant elimination tournament"});
  if(championship) {
    if (championship.format==="match" && championship.bestOf!==1) ctx.addIssue({code:"custom",message:"Single match requires bestOf=1"});
    const levels=championship.levels;
    if(levels[0]!.afterHands!==0 || levels.some((l,i)=>l.bigBlind<l.smallBlind || (i>0 && (l.afterHands<=levels[i-1]!.afterHands || l.smallBlind<levels[i-1]!.smallBlind || l.bigBlind<levels[i-1]!.bigBlind))) || levels[0]!.smallBlind!==c.rules.smallBlind || levels[0]!.bigBlind!==c.rules.bigBlind) ctx.addIssue({code:"custom",message:"Blind levels must begin at hand zero and progress monotonically"});
    if(championship.mode==="cash" && levels.length!==1) ctx.addIssue({code:"custom",message:"Cash benchmarks use fixed blinds"});
  }
  // A sit-and-go may use the original tournament prompt or the context-aware v2, but never a mix.
  const prompts=(sitAndGo ? ["six-max-tournament","six-max-tournament-context"] as const : [hu ? championship?.mode==="elimination" ? "heads-up-elimination" : "heads-up-cash" : undefined] as const).map(m=>promptSpec(m));
  const llm=c.agents.flatMap(a=>a.kind==="llm"?[a]:[]);
  if(!prompts.some(prompt=>llm.every(a=>a.promptVersion===prompt.version && a.promptDigest===digest([prompt.system,ACTION_JSON_SCHEMA]))))ctx.addIssue({code:"custom",message:"Prompt version/digest does not match game mode, or entrants use different prompts"});
  // A local policy always reads the typed tournament context, so every LLM in the same sit-and-go must see it too.
  if(sitAndGo && llm.length<c.agents.length && llm.some(a=>a.promptVersion!==promptSpec("six-max-tournament-context").version))ctx.addIssue({code:"custom",message:"A sit-and-go with local agents requires every LLM entrant on six-max-tournament-v2"});
  if (c.rules.bigBlind < c.rules.smallBlind || c.rules.stack < c.rules.bigBlind * 2 || c.rules.stack * 6 > Number.MAX_SAFE_INTEGER) ctx.addIssue({ code: "custom", message: "Invalid blinds or stacks" });
  if (c.budget.perDecisionNano > c.budget.capNano) ctx.addIssue({ code: "custom", message: "Decision cap exceeds experiment authorization" });
});
export type ExperimentConfig = z.infer<typeof ExperimentConfigSchema>;
export type ExperimentAgent = ExperimentConfig["agents"][number];
/** The model ID an entrant records (a pseudo ID naming the policy for local agents) and the version its decisions record. */
export function agentIdentity(a: ExperimentAgent): { modelId: string; decisionVersion: string } {
  return a.kind === "llm" ? { modelId: a.model.id, decisionVersion: a.promptVersion } : { modelId: `local/${a.policy.version}`, decisionVersion: a.policy.version };
}

/** Actual effective AI configuration for new ordinary-session recordings. */
export function pokerAgentConfigHash(model: import("./registry").ModelConfig, timeoutMs: number, mode?:import("./prompt").PokerMode): string {
  const prompt=promptSpec(mode);
  return digest({ kind: "llm", model, timeoutMs, dataCollection: "deny", promptVersion: prompt.version, promptDigest: digest([prompt.system, ACTION_JSON_SCHEMA]) });
}
