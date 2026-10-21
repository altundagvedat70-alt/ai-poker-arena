import { ACTION_JSON_SCHEMA, promptSpec } from "@arena/ai";
import type { RecordedRequest } from "@arena/mock-openrouter";
import { digest, ExperimentConfigSchema, type ExperimentConfig, type ExperimentManifest } from "../src/benchmark/plan";
import type { TrialResult } from "../src/benchmark/result";
import type { ResultRow } from "../src/benchmark/statistics";
import { CONTEXT_SCHEMA, tournamentContextEnabled } from "../src/championship/context";
import { nextPositions, type HandPositions } from "../src/championship/positions";
import { blindLevel } from "../src/championship/state";
import { tournamentProgress } from "../src/championship/tournament";
import { benchmarkConfig } from "./benchmark-helpers";
import { agentIdentity } from "@arena/ai";

/**
 * Decks depend on the experiment ID, which pins the source fingerprint, so every commit reshuffles them.
 * The last level puts the small blind at three starting stacks: from hand 21 every hand forces all-ins,
 * so a fixture tournament ends well inside its cap whatever the cards.
 */
export const tournamentLevels = [{ afterHands: 0, smallBlind: 1, bigBlind: 2 }, { afterHands: 3, smallBlind: 2, bigBlind: 4 }, { afterHands: 6, smallBlind: 4, bigBlind: 8 }, { afterHands: 10, smallBlind: 8, bigBlind: 16 }, { afterHands: 20, smallBlind: 60, bigBlind: 120 }];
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
/** Mock policy: shove `strong` hole cards when all-in is offered; otherwise check or fold. Always legal, so never corrected. */
const byStrength = (strong: (a: string, b: string) => boolean) => ({ behavior: (req: RecordedRequest) => {
  const text = req.body.messages.at(-1)?.content ?? "", legal = /LEGAL: ([^\n]*)/.exec(text)?.[1]?.split(" | ") ?? [];
  const [a, b] = (/Hole: (\S\S) (\S\S)/.exec(text) ?? []).slice(1).map(c => c[0]!);
  const shoves = !!a && !!b && strong(a, b), has = (p: string) => legal.some(o => o.startsWith(p));
  const action = shoves ? has("all_in") ? "all_in" : has("check") ? "check" : "call" : has("check") ? "check" : "fold";
  return { kind: "content" as const, content: JSON.stringify({ action, amount: null, public_rationale: shoves ? "Strong hand." : "Weak hand." }) };
} });
const sorted = (a: string, b: string) => [a, b].sort().join("");
/** Pairs, AK and AQ: with MASTER the tournament passes through every table size, one elimination at a time. */
export const selective = byStrength((a, b) => a === b || ["AK", "AQ"].includes(sorted(a, b)));
/** Pairs and any ace: with master "44".repeat(32), an 18-chip and a 20-chip stack bust in the same hand. */
export const loose = byStrength((a, b) => a === b || a === "A" || b === "A");
/** Pairs and two broadway cards: with master "66".repeat(32) and 80 slots, several entrants survive the cap. */
export const broadway = byStrength((a, b) => a === b || ("AKQJ".includes(a) && "AKQJ".includes(b)));
/** Mock policy: never commit chips. Nobody can bust within a few hands, so a short cap is always reached. */
export const passive = byStrength(() => false);
/**
 * Mock policy: check or fold at the opening 1/2 level, shove any two cards once blinds rise. The opening hands
 * move blinds between seats, so the first shove is a multi-way all-in between unequal stacks.
 */
export const blindShove = { behavior: (req: RecordedRequest) => {
  const text = req.body.messages.at(-1)?.content ?? "", big = Number(/Blinds [\d,]+\/([\d,]+)/.exec(text)?.[1]?.replace(/,/g, "") ?? 0);
  return big > 2 ? shoveOrCall(text) : passive.behavior(req);
} };
function shoveOrCall(text: string) {
  const legal = /LEGAL: ([^\n]*)/.exec(text)?.[1]?.split(" | ") ?? [], has = (p: string) => legal.some(o => o.startsWith(p));
  const action = has("all_in") ? "all_in" : has("call") ? "call" : "check";
  return { kind: "content" as const, content: JSON.stringify({ action, amount: null, public_rationale: "Shove." }) };
}

/**
 * Synthetic immutable results: `ends` gives every seat's stack after each hand. Positions and levels follow
 * the rules independently of tournamentProgress. A context-aware manifest records the context digest the
 * director would have handed that hand (the prefix's boundary); `edit` may then tamper with any field.
 */
export function syntheticRows(m: ExperimentManifest, ends: number[][], edit: (r: TrialResult, hand: number) => void = () => {}): ResultRow[] {
  const match = m.matches![0]!, seats = m.schedule[0]!.seats, agent = (id: string) => m.config.agents.find(a => a.id === id)!;
  let stacks = seats.map(() => m.config.rules.stack), previous: HandPositions | null = null;
  const out: ResultRow[] = [];
  for (const [hand, t] of m.schedule.entries()) {
    if (hand >= ends.length) { out.push({ index: t.index, block: t.block, status: "pending", result: null }); continue; }
    const alive = stacks.flatMap((n, seat) => n > 0 ? [seat] : []), level = blindLevel(m, hand);
    const p = nextPositions(6, alive, previous, match.initialButton!), end = ends[hand]!;
    const handed = tournamentContextEnabled(m) ? tournamentProgress(m, match, [...out, ...m.schedule.slice(hand).map(x => ({ index: x.index, block: x.block, status: "pending", result: null }))]).boundary?.context : undefined;
    const result: TrialResult = { version: 1, status: "complete", handId: t.handId, rated: true, reasons: [], decisions: [], button: p.buttonSeat, smallBlind: level.smallBlind, bigBlind: level.bigBlind,
      positions: { buttonSeat: p.buttonSeat, smallBlindSeat: p.smallBlindSeat, bigBlindSeat: p.bigBlindSeat },
      ...(handed ? { context: { schema: CONTEXT_SCHEMA, digest: digest(handed) } } : {}),
      participants: alive.map(seat => ({ agentId: seats[seat]!, configHash: digest(agent(seats[seat]!)), modelId: agentIdentity(agent(seats[seat]!)).modelId, seat, sessionId: `${t.tableId}/s${seat}`, net: end[seat]! - stacks[seat]!, startStack: stacks[seat]!, endStack: end[seat]!,
        flags: { seat, vpip: false, pfr: false, sawFlop: false, wentToShowdown: false, wonAtShowdown: false, postflop: { bets: 0, raises: 0, calls: 0, folds: 0, checks: 0 } } as never })) };
    edit(result, hand);
    previous = { ...p, bigBlindSeat: p.bigBlindSeat, dealt: alive.length };
    stacks = [...end];
    out.push({ index: t.index, block: t.block, status: "complete", result });
  }
  return out;
}
/** The same fixture with every entrant on the context-aware prompt six-max-tournament-v2. */
export function contextConfig(blocks = 80, overrides: Partial<ExperimentConfig> = {}, levels = tournamentLevels): ExperimentConfig {
  const base = sitAndGoConfig(blocks, overrides, levels), prompt = promptSpec("six-max-tournament-context");
  return ExperimentConfigSchema.parse({ ...base, name: "Six-max sit-and-go fixture (tournament context)",
    agents: base.agents.map(a => ({ ...a, promptVersion: prompt.version, promptDigest: digest([prompt.system, ACTION_JSON_SCHEMA]) })) });
}
