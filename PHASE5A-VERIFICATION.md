# Phase 5A — local verification and acceptance

Verified clean baseline: `claude/phase-4.5-tournament-context`,
`ac4e6d3fdd9196125e507b6c07cf04bbd26b3944`.
Development branch: `claude/phase-5a-hunter-foundation`.
The final conversation message identifies the final committed checkout.

## Scope and preservation

Implemented the Hunter baseline `hunter-baseline-v1`:
- a local, deterministic, rule-based policy behind the existing `DecisionMaker` interface;
- a provider-independent agent factory;
- the `local` configuration kind with pseudo model ID `local/hunter-baseline-v1`;
- the `valid-local` certification category;
- private structured diagnostics;
- audit re-execution;
- CLI examples.

See PHASE5A-HANDOFF.md for the architecture and exact rules.

Unchanged: the engine adapter and engine, poker rules, TableActor, projector, accounting, ownership,
recording, migrations and database schema, the championship outcome policy, every prompt, model
configuration, UI and `ArenaSession`. Hunter is headless. No production access, deployment, push, paid
request, budget change, dependency, CFR, reinforcement learning or video work occurred.

Verification used a new `arena-phase5a-pg` container (cached `postgres:16-alpine`, loopback 55439, tmpfs,
disposable user `arena_phase5a`). Tests used separate `arena_test_*` databases; benchmarks used
`arena_benchmark_phase5a`; browser tests used `arena_e2e`. The containers on 54329 and 55433 were not
used. The temporary container is removed at completion.

## Test results

- **Full Vitest suite:** **400/400 tests across 42 files** (Phase 4.5: 366 across 39), zero skipped.
  The 34 new tests are 8 card, 20 policy/agent/configuration and 6 PostgreSQL integration tests.
- **Chrome browser suite:** **19/19** in 4.5 minutes, against the production web build with live inference disabled. The 17 screenshots the run rewrote were restored.
- **Checks:** core and web TypeScript, and `git diff --check ac4e6d3 HEAD`, all passed.
- **Existing tests:** received only type-level adjustments. They read entrant identity through
  `agentIdentity` instead of `.model.id`/`.promptVersion`, and the LLM-only fixture is typed as such.
  No assertion changed.
- **Phase 4 CLI files:** gained the new examples; the existing examples print unchanged configurations.

## Correctness evidence

| Requirement | Evidence |
| --- | --- |
| Absolute ranking matches the engine | 2,500 check-down hands (2–6 players) through `EngineTable`: identical winners (including splits), the engine's hand-rank name equals ours, and the engine's best five scores identically; every category up to full house observed |
| Board-only, wheel, paired, double-paired, counterfeit, draws, texture | Crafted cases: board straight/flush/quads (hole cards don't play), a wheel made with a hole card and a wheel gutshot, set vs trips on a paired board, board two pair with an ace kicker, 5-6 two pair counterfeited by a higher board pair, pocket pair under a board pair, flush draw (9 outs), open-ended (8), gutshot (4), combo draw, no draws on the river, board-only straight outs excluded, monotone-board downgrade |
| Effective stacks (Refinement 1) | Heads-up: `min(350, 1050)` from both available and committed chips; multiway with an all-in opponent: per-opponent `[80, 500]`, behind `[0, 500]`, depth 250 bb, not the 2,200-chip largest stack; hand-level effective from tournament context |
| Pot odds | Multiway winnable 580 (main pot + capped street bets) → 200/780; all-in for less against a 400 bet: winnable 400, odds 0.2; ineligible side pot excluded |
| Preflop | Open, fold, check option, positional widening, style shift, three-bet, call raise, fold; push from the button vs fold from UTG at 8 bb; call or fold a shove by hand and price; blind pressure switches to push/fold one hand before a level change |
| Postflop | Value bet, check, fold air, continuation bet, value raise with a set, call top pair, a flush draw calls 1:5 and folds an overbet, pot-committed call, small-stack all-in |
| Legal and deterministic | Fuzzing on real TableActors: 6,223 six-player cash decisions, 5,494 tournament decisions (2–6 players, unequal stacks, side pots) and a heads-up run. Every action was accepted by the engine with **0 corrections**; each view gives the identical decision (deep-cloned input too); all four modes and all four streets covered; 106 and 423 all-ins |
| Information isolation | Changing every opponent's hidden cards in the server-side source leaves the projected view, and therefore the decision, identical. Hunter's modules import only `@arena/protocol`, `@arena/ai` and each other. A view with an extra field (e.g. opponent cards) is refused |
| Timeouts and cancellation | An aborted signal or a missed deadline → `fallback_timeout` (`timeout`); a refused snapshot → `fallback_error` (`fallback`) |
| Certification | `valid-local` only when everything matches; each altered condition (configuration digest, parameters, version, snapshot digest, executed action, latency, provider) → `invalid`; corrected/timeout/fallback unchanged; LLM categories unchanged |
| Prompts | All four existing system-prompt digests pinned and unchanged |

## Benchmark and championship integration (PostgreSQL integration suite)

| Scenario | Observed result |
| --- | --- |
| Six-max cash, Hunter + 5 mock LLMs, 4 blocks | All 24 hands complete, rated and replay-identical; Hunter holds every seat once per block; its seat sessions and decisions carry `local/hunter-baseline-v1` and its configuration digest; all its decisions `valid-local`; cost 0; provider requests equal LLM decisions; no budget request for the Hunter; charge = requests × 100,000; a repeat run changes nothing |
| Heads-up best-of-3 elimination, two Hunter variants | Complete with a winner; **0 provider requests, 0 charges** |
| Context sit-and-go, Hunter + 5 v2 mock LLMs | Certified; the audit verified every decision and re-executed every applied Hunter decision |
| All-Hunter sit-and-go (6 variants) | Certified. A second database run with stops after 3, 4 and 8 hands gave the identical outcome and identical decision records. Audit: all decisions verified and re-executed. 0 requests and charges |
| Tampering | An altered recorded and applied Hunter action → re-execution mismatch; an altered snapshot digest → snapshot mismatch |
| SIGKILL mid-tournament | Invalid, no champion; three earlier hands complete; Hunter decisions re-executed cleanly; one conservative recovered charge; a repeat run changes nothing |

## Benchmark outcomes (CLI, `arena_benchmark_phase5a`, mock LLMs choosing random legal actions)

The configurations were generated from the CLI examples and run at `50e9211` (each manifest pins that
source fingerprint; later commits deal different cards). These runs measure the integration, not playing strength. Opponents labelled with real model IDs are
mock stand-ins, so nothing below describes those models or Hunter's strength against real players.

| Run | Result |
| --- | --- |
| Six-max cash, 30 blocks / 180 hands | 30/30 blocks rated. Hunter: 284 decisions, all `valid-local`, +953.9 bb/100 (95% interval 97.4–1,810.4) against the random mocks; VPIP 0.10, PFR 0.09; cost $0. Mocks: −301 to +15 bb/100. 3,499 LLM requests = 349,900,000 nanodollars; 0 held, recovered, unattributed or missing audits; `rankings: null` |
| Heads-up cash, 90 blocks / 180 hands | 90/90 rated. Hunter +94.8 bb/100 (interval −32.8–222.4: **not distinguishable from zero**); 497 `valid-local` decisions; 448 LLM requests = 44,800,000 nanodollars |
| Heads-up elimination, best-of-3 | Hunter won games 1 and 2; game 3 `not_needed`; 219 LLM requests = 21,900,000 nanodollars |
| Context sit-and-go, Hunter + 5 mocks | Certified, 65 hands; Hunter finished 4th; audit 633/633 verified, all 9 applied Hunter decisions re-executed |
| All-Hunter sit-and-go | Certified, 69 hands; places by variant from 1st to 6th: deep, loose, standard, short, tight, small; audit 366/366 re-executed; 0 requests, $0 |

## Accounting reconciliation

- **Every terminal run:** 0 held and all budget sessions closed.
- **Completed runs:** 0 recovered, 0 unattributed and 0 missing audits, and charges = LLM requests × the
  100,000-nanodollar mock price.
- **Hunter itself:** 0 attempts, no reservations, no budget requests, $0.
- **All-Hunter competitions:** 0 requests, 0 charges.
- `.arena/budget-ledger.json` is unchanged, SHA-256
  `e1ad60866e4b9bd81e56bf786286b9d16b1e326053f9f21d6c434f53cdb78fdc`.
- All charges are simulated.

## Issues caught during incremental work

- **Policy calibration** (the tests caught these):
  - the preflop call-a-raise odds cap (0.30) could not be met by a standard raise; raised to 0.42;
  - call-a-shove thresholds were too tight (AQo folded getting 1.3:1); lowered;
  - an all-in call is now recorded as `call`.
- **Classifier:** a board made hand with an ace kicker read as air; it is now weak.
- **Test expectations** corrected to the defined Chen scores (JJ is premium, TT strong, K9o 4).
- **Audit:** it first accepted a model decision whose recorded and applied actions differed; it now
  rejects it before re-execution.
- **Mock opponents:** two "aggressive" mocks re-raising by the minimum produced about 215 requests per
  hand; the integration fixture uses passive and random mocks.

No failing assertion was removed or weakened to obtain a pass.

## Acceptance and remaining limits

Verdict: **PASS for the locally verified Phase 5A implementation (local policy and mock LLMs).**
No claim is made about competitive strength. Production use and live-model play are not certified.
The final full run on the delivered commit is reported in the final conversation message.

See PHASE5A-HANDOFF.md "Limitations": a deterministic heuristic baseline (exploitable, no opponent
modelling); post-hoc deadline check; audit re-execution for sit-and-go only; headless; mock opponents;
and the pre-existing items.

## Changed files

- `PHASE5A-HANDOFF.md`, `PHASE5A-VERIFICATION.md`
- `apps/arena/src/agents/factory.ts` (new)
- `apps/arena/src/agents/hunter/agent.ts`, `cards.ts`, `policy.ts` (new)
- `apps/arena/src/benchmark/eligibility.ts`, `result.ts`, `runner.ts`, `statistics.ts`
- `apps/arena/src/championship/audit.ts`, `context.ts`
- `apps/arena/src/cli/benchmark.ts`, `championship.ts`
- `packages/ai/src/experiment-config.ts`
- `apps/arena/test/hunter-cards.test.ts`, `hunter-policy.test.ts`, `hunter-postgres.test.ts` (new)
- Type-only test updates: `benchmark-helpers.ts`, `benchmark-plan.test.ts`, `benchmark-postgres.test.ts`,
  `heads-up.test.ts`, `sit-and-go-helpers.ts`, `sit-and-go-postgres.test.ts`,
  `tournament-context-postgres.test.ts`, `tournament-context.test.ts`
