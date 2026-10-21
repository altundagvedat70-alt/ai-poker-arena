# Phase 4.5 — tournament intelligence and agent context handoff

Repository: `/Users/xelle/R/ai-poker-arena`.
Verified clean baseline: `claude/phase-4-six-player-tournaments`,
`5543c07464ecf796f68200b0dc50b7cb4fb81886`.
Development branch: `claude/phase-4.5-tournament-context` (local commits only, not pushed).
The final conversation message identifies the final commit and verification verdict.

Read this and PHASE4.5-VERIFICATION.md first; recheck branch, HEAD and working tree. The owner
authorized Phase 4.5 only. Do not start Phase 5, deploy, push, access production, spend on
inference, change budgets, poker rules, existing prompts or model configuration, add dependencies or
implement Hunter, CFR or any new tournament format without separate explicit approval.

## What changed

Sit-and-go agents can now receive authorized tournament context through a new prompt version,
`six-max-tournament-v2`. Nothing else about play changed: the engine adapter, poker rules,
TableActor (including its internal hand counter), projector, accounting, ownership, recording,
certification policy, migrations, UI and model configuration are untouched. Phase 4 (v1)
tournaments behave exactly as before.

| Piece | Role |
| --- | --- |
| `packages/protocol/src/views.ts` | Strict zod schemas `TournamentHandContextSchema`, `TournamentDecisionContextSchema`, optional `AgentView.tournament` |
| `apps/arena/src/championship/context.ts` | `buildHandContext` (authoritative, pure) and `attachTournamentContext` (per-decision, fail-closed, frozen) |
| `apps/arena/src/championship/tournament.ts` | Puts the hand context in the next hand's boundary; re-derives and checks each recorded hand's digest |
| `apps/arena/src/benchmark/runner.ts` | `trialTable`/`gameModeOf` shared by live play and the audit; passes the context to `AgentManager`; records the digest |
| `apps/arena/src/agents/AgentManager.ts` | Generic `prepareView` / `onViewFailure` hook applied when the turn's snapshot is taken |
| `apps/arena/src/championship/audit.ts` | `auditDecisionSnapshots`: rebuilds every recorded decision prompt and compares the stored hash |
| `packages/ai/src/prompt.ts`, `experiment-config.ts` | v2 rendering; v1-or-v2 sit-and-go validation, mixes rejected |
| `apps/arena/src/cli/championship.ts` | `example sit-and-go-context`, `audit <experiment-id>` |

## Schema `tournament-context-v1`

`AgentView.tournament = { hand, decision }`, present only for v2 sit-and-go decisions. Then
`AgentView.handNo` equals `tournament.hand.handNumber` (the authoritative tournament hand number);
for every other view `handNo` is unchanged.

`hand` (hand-start, identical for every agent dealt into the hand):

| Field | Meaning |
| --- | --- |
| `schema` | `"tournament-context-v1"` |
| `format` | `"sit-and-go"` |
| `handNumber` | Completed verified hands + 1, from the same prefix that fixes the hand's slot, stacks and positions |
| `totalEntrants`, `remaining`, `eliminated` | 6; entrants with chips at hand start (all dealt in); 6 − remaining |
| `phase`, `headsUp` | `six-handed` … `three-handed`, `heads-up`; remaining = 2 |
| `level` | `{number, smallBlind, bigBlind, ante: 0}`: 1-based schedule index; this format has no antes |
| `nextLevel` | `{number, smallBlind, bigBlind, startsAtHand, handsUntil}` or `null` at the final level; `handsUntil = startsAtHand − handNumber` (hands after this one at the current level) |
| `standings` | `[{seat, stack, chipRank}]`: remaining entrants by hand-start stack, highest first; equal stacks share a rank |
| `eliminations` | `[{hand, seat, place, shared}]`: earlier bust-outs by seat, with the Phase 4 placement rule |

`decision` (this seat, computed when the turn's snapshot is taken):

| Field | Meaning |
| --- | --- |
| `you.handStartStack`, `you.handStartBb` | From `hand.standings` |
| `you.committed` | `handStartStack − view.you.stack`: everything put in this hand, blinds included |
| `you.stackBb` | `view.you.stack / bigBlind`, rounded to two decimals |
| `you.chipRank` | Hand-start rank |
| `opponents[]` | `{seat, handStartStack, committed, chipRank}`, one per `view.seats` entry, same order |
| `remainingOpponents` | `hand.remaining − 1` |

**Stack semantics.** Three quantities are kept distinct:
- *Hand-start* stacks come only from `hand.standings`.
- *Current available* stacks, street bets, pots, positions and actions come only from the existing projected view (`view.you`, `view.seats`, `view.pots`, `view.history`).
- *Committed* chips are the difference between the two; there is no separate chip calculation.

`attachTournamentContext` refuses the snapshot unless all of the following hold:
- the table blinds equal the level's;
- the dealt-in seats are exactly the remaining entrants;
- every seat's committed amount is at least its street bet;
- Σ committed = Σ pots + Σ street bets.

A refusal stops the hand before anything is dispatched (`onViewFailure` → the trial fails → fenced
recovery invalidates the tournament).

## Disclosure boundaries

Included: the public tournament state above, the agent's own cards and legal actions, and the
existing public view. Opponents remain seats and positions only.

Never included: other seats' hole cards, undealt board cards, seeds, deck commitments, other agents'
hidden decisions or reasoning, agent IDs, model or provider identities, the experiment ID,
authorization, budget or any manifest metadata. The schemas are strict (an extra field is rejected),
the existing predispatch hidden-card check still inspects every outgoing prompt, and the
integration suite scans every captured prompt for each item above.

**Fairness.** One hand context object is built per hand and given to every dealt-in agent; only
`decision` differs, and it is a deterministic function of that context and the agent's own view.
The snapshot is deep-frozen when it is taken. The prompt is built from it, and the action is
validated by the engine through the unchanged turn-ID path.

## Versioning and compatibility

- `six-max-tournament-v2` = the v1 system prompt plus one sentence; its user message is the v1 message
  with the context rendered after the first line. A v2 prompt without context throws (fails closed);
  it never silently degrades to v1.
- Every earlier prompt is byte-for-byte unchanged. Digests are pinned for `neutral-v1`,
  `heads-up-cash-v1`, `heads-up-elimination-v1` and `six-max-tournament-v1`.
- A sit-and-go configuration uses v1 or v2 for all six entrants; mixed versions and v2 outside a
  sit-and-go are rejected. The prompt version is part of the immutable manifest and experiment ID.
  The decision audit records `prompt_version` per decision; v2 hand results record
  `context: {schema, digest}`. v1 results never carry a context, and one that does is invalid.
- No migration and no historical rewrite. Seed commitments, schedule design (`six-max-sit-and-go-v1`)
  and replay are unchanged.

## Integrity guarantees (two separate checks)

1. **Authoritative hand-start context.** The digest recorded with each v2 hand must equal the context
   that `tournamentProgress` re-derives from the immutable results of earlier hands. Otherwise the
   tournament is `invalid` with `context-mismatch`. This proves the state the director handed out.
   **It does not prove what any individual agent was shown at decision time.**
2. **Per-decision snapshots.** `auditDecisionSnapshots` (CLI `audit <id>`) replays each played hand on
   a table built by the shared `trialTable`, from the verified boundary, the revealed seed and the
   recorded actions. At every recorded decision it rebuilds the snapshot and messages through the live
   projection, context and prompt code, and compares them with the decision audit's stored
   `prompt_hash` (and `prompt_version`). It reports verified decisions and every mismatch. It reads
   durable records only, needs no seed key and dispatches nothing. It also works for v1 tournaments.

The audit is a verification tool, not a certification gate: the certified/uncertified/invalid rules
are unchanged. `prompt_hash` is the existing 16-hex-character prefix of SHA-256 over the request
messages. Prompt text itself is still not stored.

## Hunter readiness (no strategy implemented)

`DecisionMaker.decide(view, ctx, signal)` is unchanged and provider-independent. An algorithmic agent
receives the same frozen `AgentView` with the typed `tournament` object; the prompt is only a
rendering of it. A test drives a non-LLM `DecisionMaker` through `AgentManager` with this context.

**Recommended Phase 5 approach.**
- Implement Hunter as a `DecisionMaker` that consumes `AgentView` (+ `tournament`) and returns a legal intent.
- Give it an agent kind and configuration digest in the manifest, so it is attributed, versioned and certified like LLM entrants.
- Add a decision-audit equivalent of `prompt_hash` for non-LLM agents: a digest of the frozen snapshot, so the replay audit can verify algorithmic decisions too.
- Keep solver dependencies behind that interface. All of this needs separate approval.

## Local commands

The same disposable-database, key and account rules as Phases 2–4 apply.

```sh
node --import tsx apps/arena/src/cli/championship.ts example sit-and-go-context > /private/tmp/sng-v2.json
# Edit only the unique authorizationId and the disposable accountId.
node --import tsx apps/arena/src/cli/benchmark.ts migrate
node --import tsx apps/arena/src/cli/benchmark.ts create /private/tmp/sng-v2.json
node --import tsx apps/arena/src/cli/championship.ts step <experiment-id> 30
node --import tsx apps/arena/src/cli/championship.ts report <experiment-id>
node --import tsx apps/arena/src/cli/championship.ts audit <experiment-id>
```

## Limitations

- **Cost.** v2 prompts are longer: about 280–310 more estimated tokens per prompt (roughly 730–740 vs
  430–450) in the fixtures. Reservations are sized from each actual prompt, so a cap is reached sooner;
  average reservations across a run depend on which models act and are not a like-for-like measure.
- **Chip rank** uses hand-start stacks (mid-hand chips in the pot make a live rank ambiguous).
  Standings list only remaining entrants; eliminated seats appear in `eliminations`.
- **Hands with no decisions.** When the blinds put everyone all-in, nobody is prompted, so no prompt
  shows that hand number.
- **No memory.** Agents still have no cross-hand memory and see only public actions of the current
  hand; earlier hands' actions are not summarized.
- **Audit scope.** The per-decision audit covers sit-and-go tournaments only. The hash stores the
  initial request's messages (retries add a repair message that is not separately hashed).
- **Pre-existing, unchanged:** the conservative charge of an undispatched reservation, database-order
  decision lists in `buildTrialResult`, and an intermittent `ECONNRESET` in the Phase 1 SIGSTOP
  ownership test (also seen on baseline `5543c07`).
- Live models, real billing, production migration and load remain untested.
