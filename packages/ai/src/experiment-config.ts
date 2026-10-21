import { createHash } from "node:crypto";
import { z } from "zod";
import { ModelConfigSchema } from "./registry";
import { PROMPT_VERSION, SYSTEM_PROMPT, ACTION_JSON_SCHEMA } from "./prompt";

export const canonical = (value: unknown): string => JSON.stringify(value, (_k, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v);
export const digest = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");
const nano = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const ExperimentConfigSchema = z.object({
  name: z.string().min(1).max(200),
  agents: z.array(z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), kind: z.literal("llm"), model: ModelConfigSchema,
    promptVersion: z.literal(PROMPT_VERSION), promptDigest: z.literal(digest([SYSTEM_PROMPT, ACTION_JSON_SCHEMA])) }).strict()).length(6),
  versions: z.object({ engineId: z.string().min(1), engineDigest: z.string().length(64), applicationCommit: z.string().regex(/^[0-9a-f]{40}$/), applicationDigest: z.string().length(64), node: z.string().min(1) }).strict(),
  rules: z.object({ variant: z.literal("6-max-nlhe"), smallBlind: nano, bigBlind: nano, stack: nano, timeoutMs: z.number().int().min(100).max(120000), graceMs: z.number().int().min(0).max(30000) }).strict(),
  blocks: z.number().int().min(1).max(10000),
  budget: z.object({ authorizationId: z.string().min(1).max(200), accountId: z.string().min(1).max(200), capNano: nano, perDecisionNano: nano }).strict(),
  eligibility: z.object({ policy: z.literal("strict-v1"), minBlocks: z.number().int().min(30), minHandsPerAgent: z.number().int().min(180), corrections: z.literal("exclude-block"), failures: z.literal("exclude-block"), humans: z.literal("forbidden") }).strict(),
  inference: z.literal("local-mock"),
}).strict().superRefine((c, ctx) => {
  if (new Set(c.agents.map(a => a.id)).size !== 6) ctx.addIssue({ code: "custom", message: "Agent IDs must be unique" });
  if (c.rules.bigBlind < c.rules.smallBlind || c.rules.stack < c.rules.bigBlind * 2 || c.rules.stack * 6 > Number.MAX_SAFE_INTEGER) ctx.addIssue({ code: "custom", message: "Invalid blinds or stacks" });
  if (c.budget.perDecisionNano > c.budget.capNano) ctx.addIssue({ code: "custom", message: "Decision cap exceeds experiment authorization" });
});
export type ExperimentConfig = z.infer<typeof ExperimentConfigSchema>;

/** Actual effective AI configuration for new ordinary-session recordings. */
export function pokerAgentConfigHash(model: import("./registry").ModelConfig, timeoutMs: number): string {
  return digest({ kind: "llm", model, timeoutMs, dataCollection: "deny", promptVersion: PROMPT_VERSION, promptDigest: digest([SYSTEM_PROMPT, ACTION_JSON_SCHEMA]) });
}
