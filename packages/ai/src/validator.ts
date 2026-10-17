import { z } from "zod";
import type { ActionIntent, LegalActions } from "@arena/protocol";

/*
 * DecisionValidator: model text → a legal action, or a reason it is not one.
 *
 * 1. Extract JSON (code fences and surrounding text tolerated).
 * 2. Validate strictly against the action schema.
 * 3. Normalise wording that cannot change the decision (bet↔raise naming,
 *    call→check when nothing is owed, fold→check when checking is free).
 * 4. Check legality against the engine's legal set; clamp an out-of-range
 *    amount for an action type that is legal ("corrected"); anything else
 *    is illegal and the caller repairs or falls back.
 *
 * The result is only ever a proposal: the table actor and the engine still
 * validate it, so a model can never change game state directly.
 */

export const ModelActionSchema = z
  .object({
    action: z.enum(["fold", "check", "call", "bet", "raise", "all_in"]),
    amount: z.number().int().positive().nullable(),
    public_rationale: z.string().max(2_000),
  })
  .strict();
export type ModelAction = z.infer<typeof ModelActionSchema>;

export type ParseResult =
  | { ok: true; action: ModelAction }
  | { ok: false; error: "empty" | "invalid_json" | "invalid_schema"; detail: string };

export function parseModelOutput(content: string | null | undefined): ParseResult {
  if (!content || !content.trim()) return { ok: false, error: "empty", detail: "No content" };
  const json = extractJson(content);
  if (json === undefined) return { ok: false, error: "invalid_json", detail: "No JSON object found" };
  const candidate = normaliseKeys(json);
  const parsed = ModelActionSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, error: "invalid_schema", detail: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") };
  }
  return { ok: true, action: { ...parsed.data, public_rationale: parsed.data.public_rationale.trim().slice(0, 280) } };
}

function extractJson(text: string): unknown | undefined {
  const unfenced = text.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
  try {
    return JSON.parse(unfenced);
  } catch {
    // Fall through: find the first balanced {...} block.
  }
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, i + 1));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** Accept common spellings that carry the same meaning; reject anything else in validation. */
function normaliseKeys(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const o = { ...(value as Record<string, unknown>) };
  if (typeof o.action === "string") {
    const a = o.action.trim().toLowerCase().replace(/[\s-]+/g, "_");
    o.action = a === "allin" ? "all_in" : a;
  }
  if (typeof o.amount === "string" && /^\d+$/.test(o.amount.trim())) o.amount = Number(o.amount.trim());
  if (typeof o.amount === "number" && Number.isFinite(o.amount) && Number.isInteger(Math.round(o.amount)) && Math.abs(o.amount - Math.round(o.amount)) < 1e-9) {
    o.amount = Math.round(o.amount);
  }
  if (o.amount === undefined) o.amount = null;
  // Only bet and raise carry an amount; any number sent with another action is ignored.
  if (o.action !== "bet" && o.action !== "raise") o.amount = null;
  if (o.public_rationale === undefined) o.public_rationale = "";
  return o;
}

export type Resolution =
  | { legal: true; intent: ActionIntent; corrected: boolean; notes: string[] }
  | { legal: false; reason: string };

export function resolveAction(action: ModelAction, legal: LegalActions): Resolution {
  const notes: string[] = [];
  let kind = action.action;
  const amount = action.amount;

  // Naming normalisations that do not change the decision.
  if (kind === "bet" && !legal.bet && legal.raise) {
    kind = "raise";
    notes.push("bet → raise (facing a bet)");
  } else if (kind === "raise" && !legal.raise && legal.bet) {
    kind = "bet";
    notes.push("raise → bet (no bet to raise)");
  }
  if (kind === "call" && !legal.call && legal.canCheck) {
    kind = "check";
    notes.push("call → check (nothing to call)");
  }
  if (kind === "fold" && !legal.canFold && legal.canCheck) {
    kind = "check";
    notes.push("fold → check (checking is free)");
  }

  switch (kind) {
    case "fold":
      return legal.canFold ? ok({ kind: "fold" }) : { legal: false, reason: "fold is not available" };
    case "check":
      return legal.canCheck ? ok({ kind: "check" }) : { legal: false, reason: `cannot check: ${legal.toCall} to call` };
    case "call":
      return legal.call ? ok({ kind: "call" }) : { legal: false, reason: "nothing to call" };
    case "all_in": {
      if (legal.raise || legal.bet) return ok({ kind: "all_in" });
      if (legal.call?.allIn) return ok({ kind: "all_in" });
      return { legal: false, reason: "all-in is not available: betting is not reopened to you" };
    }
    case "bet":
    case "raise": {
      const range = kind === "bet" ? legal.bet : legal.raise;
      if (!range) return { legal: false, reason: `${kind} is not available` };
      if (amount === null) return { legal: false, reason: `${kind} needs an amount` };
      if (amount >= range.max) {
        if (amount > range.max) notes.push(`amount ${amount} above maximum → all-in ${range.max}`);
        return { legal: true, intent: { kind: "all_in" }, corrected: amount > range.max, notes };
      }
      if (amount < range.min) {
        notes.push(`amount ${amount} below minimum → ${range.min}`);
        return { legal: true, intent: { kind, amount: range.min }, corrected: true, notes };
      }
      return ok({ kind, amount });
    }
  }

  function ok(intent: ActionIntent): Resolution {
    return { legal: true, intent, corrected: false, notes };
  }
}

/** The fallback for every failure path: check if free, otherwise fold. Never puts chips in. */
export function fallbackIntent(legal: LegalActions): ActionIntent {
  return legal.canCheck ? { kind: "check" } : { kind: "fold" };
}
