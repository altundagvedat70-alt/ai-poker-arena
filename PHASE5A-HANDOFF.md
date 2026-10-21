# Phase 5A — The Hunter foundation handoff

Repository: `/Users/xelle/R/ai-poker-arena`.
Verified clean baseline: `claude/phase-4.5-tournament-context`,
`ac4e6d3fdd9196125e507b6c07cf04bbd26b3944`.
Development branch: `claude/phase-5a-hunter-foundation` (local commits only, not pushed).
The final conversation message identifies the final commit and verification verdict.

Read this and PHASE5A-VERIFICATION.md first. Recheck branch, HEAD and working tree. The owner
authorized Phase 5A only. Do not start Phase 5B, deploy, push, access production, call paid APIs,
change budgets, the engine, poker rules, existing prompts, model configuration or the UI, add
dependencies, or implement CFR, reinforcement learning or video work without explicit approval.

## What exists now

The Hunter is a locally executed, deterministic poker policy, `hunter-baseline-v1`. It plays in
Phase 2 benchmarks and Phase 3–4 championships through the existing director, runner, AgentManager,
TableActor and engine. It sends no provider request, reserves no budget and is headless: it is not
wired into ArenaSession, live tables or the UI.

It is a rule-based heuristic baseline. It is not derived from, and makes no claim to approximate, a
game-theoretic equilibrium. Being deterministic, it is exploitable by design.

| Piece | Role |
| --- | --- |
| `agents/hunter/cards.ts` | Absolute best-five ranking; relative strategic strength; Chen-formula preflop categories; board texture |
| `agents/hunter/policy.ts` | `decide(view, parameters) → {intent, corrected, diagnostics}`; stack and pot arithmetic; legality check |
| `agents/hunter/agent.ts` | `HunterAgent` (a `DecisionMaker`); decision record; `snapshotDigest`; `HUNTER_MODEL_ID` |
| `agents/factory.ts` | `createDecisionMaker(agentConfig, deps)`: LLM → `PokerAgent`, local → `HunterAgent` |
| `packages/ai/src/experiment-config.ts` | `local` agent kind; `agentIdentity(a)` → `{modelId, decisionVersion}` |
| `benchmark/eligibility.ts` | `valid-local` certification category |
| `championship/audit.ts` | Local decisions verified by snapshot digest and policy re-execution |
| CLI | `benchmark example hunter`, `championship example sit-and-go-hunter` |

## Agent architecture

All entrants are driven through the unchanged `DecisionMaker.decide(view, ctx, signal)` with the same
frozen, projector-built `AgentView`, plus the typed tournament context when the format provides it.

The runner builds every entrant with `createDecisionMaker`. Seat policies, attribution, recording,
statistics and certification all read identity through `agentIdentity`:
- an LLM's model ID and prompt version, or
- `local/hunter-baseline-v1` and `hunter-baseline-v1` for the Hunter.

A future hybrid agent would add a configuration kind and a factory branch. The `hybrid` kind is
deliberately rejected today.

Hunter's code imports only `@arena/protocol`, `@arena/ai` and its own modules; a test enforces this.
It never receives the table actor, the engine, the database, seeds or other seats' cards. If an input
carries anything outside the strict `AgentView` schema, the decision is refused (`fallback_error`,
`invalid_schema`).

### Configuration (immutable, hashed)

```json
{ "id": "hunter", "kind": "local",
  "policy": { "name": "hunter", "version": "hunter-baseline-v1",
              "parameters": { "pushFoldBb": 12, "betFraction": 0.6, "style": "standard" } } }
```

- **Parameters are strict:** `pushFoldBb` is an integer from 3 to 30, `betFraction` is 0.25–1.5, and `style` is `tight`, `standard` or `loose`.
- **Hashing and attribution:** the entry is part of the manifest and experiment ID; `digest(entry)` is its configuration hash on seat sessions, participants and decisions.
- **LLM configs are unchanged:** LLM-only configurations parse byte-identically.
- **Sit-and-go fairness:** a sit-and-go containing a local agent requires every LLM entrant on `six-max-tournament-v2`, so all entrants see the same tournament context. All-local sit-and-gos are allowed.

## Strategy: `hunter-baseline-v1`

**Stack arithmetic** (`readStacks`, per live opponent, never one stack standing in for all):
- `streetEffective = min(you.stack + you.streetBet, opp.stack + opp.streetBet)`: both players' available and committed-this-street chips.
- `behindEffective = min(you.stack, opp.stack)`: what both can still add (0 against an all-in opponent).
- `handEffective = min(hand-start stacks)` when tournament context is present.
- `atRisk`: the most this seat can still lose this street to any single live opponent.
- Strategic depth `effectiveBb`: the largest per-opponent effective stack (hand-level when known), divided by the big blind.

**Pot odds** (`readPot`): `toCall / (winnable + toCall)`. `winnable` counts collected pots this seat is
eligible for, plus every street bet capped at this seat's maximum commitment this street. Calling all-in
for less therefore cannot "win" the excess of a larger bet, and ineligible side pots are excluded.

**Preflop** (Chen score, shifted by one point for `tight`/`loose`):
- **Push/fold** at or below `pushFoldBb` (depth measured in the next level's big blind when it arrives within two hands):
  - unopened: push at or above a positional threshold (UTG 9 … BTN/SB 6, heads-up BTN 4 / BB 6; −2 at 6 bb or less);
  - facing an all-in: call at Chen ≥ 9, or ≥ 7 when pot odds ≤ 0.33 (−1 at 5 bb or less).
- **Open:** raise to 2.5 bb plus one per limper at or above UTG 10 / MP–HJ 9 / CO 8 / BTN–SB 7 / BB 8 (heads-up BTN 6, BB 8); otherwise check the option or fold.
- **Defend:** premium hands (Chen ≥ 12) three-bet to 3×, or go all-in if that is a third of the stack or more. Chen ≥ 9 calls when odds ≤ 0.42 and depth ≥ 15 bb. Against a re-raise: all-in at Chen ≥ 14; call at ≥ 12 with odds ≤ 0.25; otherwise fold.

**Postflop** (relative class from `readPostflop`):
- **Checked to:**
  - monster or strong: bet `betFraction` × pot (all-in if that is at least 70% of the stack);
  - medium: a thin bet heads-up as the preflop aggressor;
  - draw: a semi-bluff as the aggressor with two or fewer opponents before the river;
  - air: a third-pot continuation bet heads-up on a dry flop as the aggressor;
  - otherwise check.
- **Facing a bet:**
  - monster: raise (all-in at a stack-to-pot ratio of 2 or less);
  - strong: call (all-in at a ratio of 1 or less);
  - pot-committed (a ratio of 0.5 or less, or half the hand-start stack committed): call with anything but air;
  - medium: call at odds ≤ 0.30 (≤ 0.25 on the river);
  - weak: call at odds ≤ 0.20;
  - draw: call when the outs estimate (4% per out on the flop, 2% on the turn, capped at 60%) meets the odds;
  - otherwise fold.
- **Legality:** sizes are clamped to the legal range, and the maximum becomes all-in. An all-in is only
  emitted when a bet or raise is possible; otherwise it is a call. Every intent is checked against the
  legal set, and an illegal one would be replaced and recorded as `corrected`; this has never happened
  in the tests.

**Absolute vs relative strength.**
- `evaluate` is a standard best-five ranking, checked against the engine's showdown evaluator.
- `readPostflop` separately reports:
  - whether the hole cards contribute beyond kickers;
  - board-only hands (chops);
  - counterfeited two pair;
  - the pair class (overpair, top, second, bottom, underpair), with the kicker;
  - flush, open-ended and gutshot draws (straight outs must use a hole card), including wheel draws;
  - board texture (paired, double-paired, monotone, flush or straight possible).

  The class is monster, strong, medium, weak, draw or air. These are heuristics, not equities.

## Decision records and diagnostics

A Hunter decision in `ai_decisions` has:
- `model_id = local/hunter-baseline-v1`, `prompt_version = hunter-baseline-v1`;
- `prompt_hash` = the 64-hex `snapshotDigest` of the exact snapshot;
- `attempts = 0`, no costs, `provider = local`, empty `public_rationale`, no reasoning text, no raw content.

`parsed` holds `{policy: {name, version, configHash}, snapshot, intent, diagnostics}`. The diagnostics are:
- policy version, street, mode, reason code;
- position, players, raises this street, aggressor;
- hand class: the Chen category, or the relative/absolute class, pair, counterfeit, outs, draws and texture;
- effective bb, chips at risk, per-opponent effective stacks;
- pot odds, amount to call, winnable pot;
- stack in bb, blind pressure, and the chosen intent.

Diagnostics describe the agent's own hand, so they are private. They are stored only in `parsed`,
which no API, prompt or spectator path reads; benchmark tables are excluded from history and review
anyway. No paid-request audit row exists for a Hunter decision (`recordDecision` is a no-op at zero
attempts).

## Certification

`valid-local` requires all of the following; otherwise the decision is `invalid` (an integrity failure):
- the record names this entrant's policy name, version and configuration digest;
- it records the snapshot digest it read;
- it has `model` source, no error and no provider;
- latency is within `rules.timeoutMs`;
- the recorded intent is exactly the applied action.

Timeouts (an already-aborted signal or a missed deadline), fallbacks (`fallback_*`, including a refused
snapshot) and corrections use the existing categories. The certified, uncertified and invalid
championship outcomes and migration 0008 are unchanged.

## Audit

`auditDecisionSnapshots` (CLI `championship audit <id>`) rebuilds every sit-and-go decision through
the live code path:
- **LLM decisions:** compared by prompt hash.
- **Hunter decisions:** the snapshot digest must match. Then, for applied policy decisions, the policy
  is run again on the rebuilt snapshot, and its intent must equal the recorded intent and the applied
  action.

## Local commands

The same disposable-database, key and account rules as Phases 2–4.5 apply.

```sh
node --import tsx apps/arena/src/cli/benchmark.ts example hunter > /private/tmp/hunter-cash.json
node --import tsx apps/arena/src/cli/championship.ts example sit-and-go-hunter > /private/tmp/hunter-sng.json
# Edit only the unique authorizationId and the disposable accountId; then migrate, create, step, report
node --import tsx apps/arena/src/cli/championship.ts audit <experiment-id>
```

## Recommended next steps (each needs approval)

1. Extend the replay audit to heads-up and cash benchmarks (today it covers sit-and-go).
2. Measure Hunter against stronger fixed opponents (other parameter sets, scripted exploitative bots)
   with the existing paired-block statistics before any policy change, and version every change
   (`hunter-baseline-v2`, …).
3. Phase 5B (solver/CFR) should keep the `DecisionMaker` boundary, the snapshot digest and
   re-execution audit, and pin any solver artefact (abstraction, strategy table) by digest in the
   policy configuration.

## Limitations

- Deterministic, tight and simple: no opponent modelling, no mixed strategies, no multi-street plans,
  fixed bet fractions, no blockers or nut awareness, coarse relative classes.
- The deadline is checked after the synchronous policy returns; it cannot be pre-empted mid-computation
  (the policy takes well under a millisecond).
- The replay audit covers sit-and-go tournaments only. Hunter decisions in cash and heads-up benchmarks
  are certified by `valid-local` but not re-executed by the audit.
- Headless only: no live table, spectator or UI integration.
- Mock LLM opponents play random or passive legal actions. Benchmark results say nothing about real
  models or about Hunter's strength against them.
- Pre-existing and unchanged: conservative charging of an undispatched reservation, database-order
  decision lists, and the intermittent Phase 1 ownership SIGSTOP test.
