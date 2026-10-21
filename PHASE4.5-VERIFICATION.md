# Phase 4.5 — local verification and acceptance

Verified clean baseline: `claude/phase-4-six-player-tournaments`,
`5543c07464ecf796f68200b0dc50b7cb4fb81886`.
Development branch: `claude/phase-4.5-tournament-context`.
The final conversation message identifies the final committed checkout.

## Scope and preservation

Added the typed `tournament-context-v1` agent context and prompt `six-max-tournament-v2` for six-max
sit-and-go tournaments. It covers:
- the authoritative tournament hand number, level, next level and hands until it;
- entrants, remaining, eliminated, phase and heads-up;
- hand-start standings with chip ranks, and the elimination history by seat and place;
- hand-start stacks, chips committed and stacks in big blinds, derived per decision from the existing view.

Two separate integrity checks were added (a hand-level context digest and a per-decision replay
audit), plus CLI `example sit-and-go-context` and `audit`. See PHASE4.5-HANDOFF.md for the exact schema.

Unchanged: the engine adapter, poker rules, TableActor and its internal hand counter, the projector,
accounting, ownership, recording, certification policy, database schema and migrations, UI,
`config/models.json`, and every existing prompt. v1 tournaments are fully backward-compatible. No
production access, deployment, push, paid request, budget change or dependency installation occurred.
Hunter, CFR and new formats were not implemented.

Verification used a new `arena-phase45-pg` container (cached `postgres:16-alpine`, loopback 55439,
tmpfs, disposable user `arena_phase45`). Tests used separate `arena_test_*` databases, the CLI
demonstration used `arena_benchmark_phase45`, and browser tests used `arena_e2e`. The containers
on 54329 and 55433 were not used. The temporary container is removed at completion.

## Test results

Final automated verification: **366 tests across 39 files** (Phase 4: 349 across 37), zero skipped.
The 17 new tests are 11 pure/TableActor/AgentManager tests and 6 PostgreSQL integration tests.

- **Full run at `bfa3a89`:** 365/366. The one failure is the pre-existing Phase 1 ownership SIGSTOP/SIGCONT
  test with `fetch failed` / `ECONNRESET`. That test's code is untouched (empty diff for `apps/arena/src/server`
  and the test file). Isolated reruns: 8 of 9 passed on this branch; on a clean worktree of baseline
  `5543c07` the same test failed 1 of 6 with the same error. It is a pre-existing intermittent failure,
  not a Phase 4.5 regression.
- **Final run:** a full run on the delivered commit is reported in the final conversation message.
- **Chrome browser suite:** 19/19 in 4.5 minutes, against the production web build with live inference
  disabled. The 17 screenshots the run rewrote were restored.
- **Checks:** core and web TypeScript, and `git diff --check 5543c07 HEAD`, all passed.

Commands are the Phase 4 commands with `arena_phase45` in the URLs.

## Tournament-context correctness

| Requirement | Evidence |
| --- | --- |
| Hand numbering | `handNumber` = completed verified hands + 1 = the slot the director plays next (asserted for every prefix). In the integration run, every played hand's context equals an independent recomputation from the prefix, `HAND #n` and `TOURNAMENT: … hand #n` agree in every prompt, and numbers never decrease. v2 `AgentView.handNo` equals `handNumber`; TableActor's own counter is untouched |
| Blind levels | Every level edge of the five-level schedule: level number, blinds, `ante: 0`, `nextLevel.startsAtHand`, `handsUntil` (= startsAtHand − handNumber, checked for 25 prefixes), `null` at the final level; recorded hand blinds match the context |
| Remaining / eliminated | Per hand, `remaining` = participants dealt in and `eliminated` = 6 − remaining |
| Permanent elimination | History accumulates seat, hand and place, including a same-hand bust-out (20 and 10 chips → 3rd and 4th) and shared places (two 20-chip stacks → tied 5th); eliminated seats never reappear in standings |
| Stack in bb | `stackBb` = current stack / big blind (two decimals) and `handStartBb`, at every decision of a played hand |
| Three-to-two | The 4-handed→heads-up step (two bust-outs at once) gives `remaining: 2`, `phase: heads-up`, `headsUp: true`; heads-up integration hands match `headsUp` |
| Opponent stacks | Hand-start standings equal recorded participant start stacks (sorted by stack) in every integration hand; per decision, `committed = handStart − current` for every seat and ≥ its street bet; Σ committed = Σ pots + Σ street bets at every decision across preflop and later streets |
| Equal public context | All dealt-in agents in a hand receive the same `hand` object (digest-equal); in the integration run the four public context lines are identical across every prompt of each hand |
| Immutable snapshots | The snapshot is deep-frozen; writes to `handNo`, `committed` or `standings` throw; building the prompt does not change it; inconsistent snapshots are refused (blinds, seats, chip sums, double attach) and a refusal dispatches nothing |
| Algorithmic interface | A non-LLM `DecisionMaker` through `AgentManager` receives the same frozen typed snapshot |

## Information isolation

- The schemas are strict: an added `seed` field or opponent `modelId` is rejected.
- Rendering never prints agent IDs, model names, seeds, commitments or experiment IDs (unit test).
- **Integration:** every one of the captured provider prompts was checked as follows.
  - Every card token is either the seat's own hole cards or a board card already dealt, and the
    prompt's board is a prefix of the hand's final board, so no future cards appear.
  - No other seat's hole card appears.
  - None of the following appears: the experiment ID, master seed, seed key, any deck commitment,
    any agent ID or model ID.
- The existing predispatch hidden-card check still runs for every request.

## Context integrity (two separate checks)

1. **Hand-level, authoritative.** Each v2 hand records `{schema, digest}` of its hand-start context;
   `tournamentProgress` re-derives it from earlier immutable results. A missing or altered digest, or a
   digest on a v1 hand, makes the tournament `invalid` (`context-mismatch`). This does not by itself
   prove what each agent saw.
2. **Per-decision.** The replay audit rebuilt and verified **every** recorded decision prompt:
   - main integration run: 26 hands, **104/104** decisions (and the final-suite run 33 hands, 109/109);
   - CLI demonstration: 70 hands, **931/931**;
   - v1 tournament: all decisions;
   - SIGKILL-recovered tournament: the three completed hands;
   - uncertified tournament: all decisions.

   The hashes of the prompts the mock provider actually received equal the stored decision-audit hashes
   one for one. Altering one stored hash produces exactly one reported mismatch.

## Reliability, certification and accounting

| Scenario | Observed result |
| --- | --- |
| Certified v2 tournament | 26 hands, 104 requests, 10,400,000 nanodollars ($0.0104 simulated), 0 held/recovered/unattributed/missing audits; every hand replayed and seed-verified; a repeated run changed neither outcome nor accounting |
| Resume | Stops after 2, 3 and 6 hands, then completes: same outcome, same per-hand context digests, byte-identical prompt texts in the same order, same request count, clean audit |
| SIGKILL mid-hand | Fenced recovery: invalid, no champion, earlier three hands keep their contexts and pass the audit, recovered hold charged once |
| Uncertified | Corrections (first request per hand) and timeouts (seat 1): complete, `uncertified`, no champion |
| Invalid | Provider mismatch → invalid; one-nanodollar cap → invalid, zero requests |
| v1 compatibility | No context in results or prompts; every v1 prompt is the Phase 4 text; certified; audit verifies all v1 decisions; only `six-max-tournament-v1` recorded. The whole Phase 4 suite passes |
| Phase 1–4 suites | Unchanged and passing, apart from the pre-existing intermittent ownership test noted above |
| CLI v2 demo | Certified, 70 hands, 931 requests, $0.0931 simulated, 0 held, audit 931/931 |

The only Phase 4 test change: its correction fixture now corrects the first request of each hand
instead of every request from seat 0, which a reshuffled deck could leave without a raise range. Its
assertions are unchanged, and it was checked on 8 decks.

Prompt size: v2 prompts are about 260–310 estimated tokens longer than v1 (433→741, 448→730 and 443→703 in three
runs). Reservations are computed from each actual prompt. Average reservations across a run moved in
both directions between runs because they depend on which models act, so they are not reported as a
cost ratio.

`.arena/budget-ledger.json` is unchanged, SHA-256
`e1ad60866e4b9bd81e56bf786286b9d16b1e326053f9f21d6c434f53cdb78fdc`. All charges are simulated.

## Issues caught during incremental work

- Tests first assumed that every hand prompts someone; hands where the blinds put everyone all-in
  have no decisions. The assertion now compares against the hands with recorded decisions.
- A unit test first expected v1 and v2 manifests to share seating; the prompt version is part of the
  experiment identity, so seating and decks are committed separately, as intended.
- The Phase 4 correction fixture's dependence on the deck is described above.

No failing assertion was removed or weakened to obtain a pass.

## Acceptance and remaining limits

Verdict: **PASS for the locally verified Phase 4.5 mock implementation.**
Production rollout and live-model tournaments are not certified.

See PHASE4.5-HANDOFF.md "Limitations": longer prompts; hand-start chip ranks; hands without
decisions; no cross-hand memory; audit scope (sit-and-go, initial request); and pre-existing items.

## Changed files

- `PHASE4.5-HANDOFF.md`, `PHASE4.5-VERIFICATION.md`
- `apps/arena/src/agents/AgentManager.ts`
- `apps/arena/src/benchmark/result.ts`
- `apps/arena/src/benchmark/runner.ts`
- `apps/arena/src/championship/audit.ts` (new)
- `apps/arena/src/championship/context.ts` (new)
- `apps/arena/src/championship/tournament.ts`
- `apps/arena/src/cli/championship.ts`
- `apps/arena/test/sit-and-go-helpers.ts`
- `apps/arena/test/sit-and-go-postgres.test.ts`
- `apps/arena/test/sit-and-go.test.ts`
- `apps/arena/test/tournament-context-postgres.test.ts` (new)
- `apps/arena/test/tournament-context.test.ts` (new)
- `packages/ai/src/experiment-config.ts`
- `packages/ai/src/prompt.ts`
- `packages/protocol/src/views.ts`
