# Phase 4 — local verification and acceptance

Verified clean baseline: `codex/phase-3-heads-up-championships`,
`551d309ef3fa600077db3715ebd1cb831ad1ca61`.
Development branch: `claude/phase-4-six-player-tournaments`.
The final conversation message identifies the final committed checkout.

## Scope and preservation

Implemented six-entrant six-max sit-and-go tournaments as a new Phase 3 championship format: seed-
committed fixed seating and initial button, hand-based blind levels, permanent elimination, same-
hand bust-out ranking with shared places, exactly one champion on normal completion, no champion at
the hand cap, and certified / uncertified / invalid outcomes. One tournament per experiment.

The engine adapter, poker rules, accounting authority, ownership, model configuration file,
existing prompts, public routes, authentication and UI source are unchanged. TableActor, runner,
result, plan and statistics changes are additive and gated on elimination / sit-and-go designs.
Six-player cash and heads-up behavior is preserved (all prior tests pass unmodified).

No production access, deployment, GitHub push, paid API request, dependency installation,
existing-budget change, Hunter, multi-tournament series, video, Godot or spectator work occurred.

## Database migration

`0008_tournament_publication.sql` (see PHASE4-HANDOFF.md) adds one guard trigger function on
`championships` and `championship_matches`. No tables, columns, constraints or rows are changed, and
historical results, certifications, balances and accounting records are untouched. It was applied
only to disposable databases. All 25 Phase 2/3 PostgreSQL tests (complete, invalid, not-needed,
SIGKILL recovery, lease loss, real outage, recording and publication failures) pass with it applied.

Verification used a new `arena-phase4-pg` container (cached `postgres:16-alpine`, loopback port
55439, tmpfs data, disposable user `arena_phase4`, test-only trust auth). Integration tests created
and dropped separate `arena_test_*` databases; the CLI demonstration used `arena_benchmark_phase4`
and `arena_benchmark_phase4b`; browser tests used only `arena_e2e`. Existing containers on ports
54329 and 55433 were not used. The temporary container is removed at completion.

## Test results

Baseline on this machine before any change: **319/319** tests across 34 files.

Final automated verification: **349/349 tests passed across 37 files**, zero skipped, 93.8 s,
`--maxWorkers=3`. New: 1 engine differential, 12 pure sit-and-go tests, 17 PostgreSQL integration
and failure-injection tests. Core and web TypeScript and `git diff --check` passed.

The full Chrome browser suite passed **19/19 tests in 4.6 minutes** against the local production
web build with live inference disabled (streaming, pause/resume/stop, reconnect, hidden cards, human
play and leaving, mobile layouts, frozen model selection, review and bundle secret checks). No
tournament UI is claimed. The 17 tracked screenshots the run rewrote were restored before commit.

```sh
TEST_DATABASE_ADMIN_URL=postgres://arena_phase4@127.0.0.1:55439/postgres \
DATABASE_URL=postgres://arena_phase4@127.0.0.1:55439/postgres \
OPENROUTER_API_KEY= OPENROUTER_API_KEY_FILE= \
ARENA_DISABLE_LIVE=1 ARENA_CATALOG_CHECK=off \
node node_modules/vitest/vitest.mjs run --maxWorkers=3

TEST_DATABASE_ADMIN_URL=postgres://arena_phase4@127.0.0.1:55439/postgres \
OPENROUTER_API_KEY= OPENROUTER_API_KEY_FILE= \
ARENA_DISABLE_LIVE=1 ARENA_CATALOG_CHECK=off \
node node_modules/@playwright/test/cli.js test

node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit --incremental false
node node_modules/typescript/bin/tsc -p apps/web/tsconfig.json --noEmit --incremental false
git diff --check 551d309 HEAD
```

## Position differential (the stop condition)

**Engine level** (`tournament-positions.test.ts`): 1,500 seeded tournaments, **11,343 hands**, each
played on one continuous `EngineTable` (forced only on hand 1, then rotating itself, with busted
entrants stood up) and again on a fresh per-hand table forced with `nextPositions`. Every hand had
identical public and private events, positions and end stacks: **zero discrepancies**. Coverage
(each asserted non-zero): 1,781 hands with two or more bust-outs, 958 with three or more, 532 hands
after a busted big blind at 3+ handed, 6,338 heads-up hands, and all three 3→2 branches (previous
big blind survives 558; previous big blind busted, previous small blind survives 378; both busted,
next seat 186). Equal and unequal starting stacks, four blind sizes and two aggression profiles.

**Recorded end to end** (`sit-and-go-postgres.test.ts`): a fixed-blind tournament played through the
director, TableActor and PostgreSQL; its 47 recorded hands (eliminations at hands 1, 2, 3, 23 and 47,
one of them a same-hand bust-out) were re-driven on one continuous engine table with the revealed
seeds and recorded actions: **zero differences** in events or stacks.

No discrepancy was observed, so the adapter needed no change.

## Tournament completion evidence

Deals follow the experiment ID, which pins the source fingerprint, so every commit deals different
cards. The figures below were recorded by the full run at `6e73392`; runs at later commits show
other deals with the same asserted invariants (the final run is reported in the conversation).

| Scenario | Observed result |
| --- | --- |
| Certified tournament | 31 hands; eliminations at hands 23, 25, 28, 29, 31; places 1–6; one champion; 130 requests; 13,000,000 nanodollars ($0.013 simulated); 0 held, 0 recovered, 0 unattributed, 0 missing audits; per-agent cost sums to the charge |
| Durable state | Match and championship hashes verify; every unplayed slot `not-played:eliminated`; rewrite/delete rejected |
| Every hand | Survivors only, exact stack carry, scheduled level, replay identical and seed-verified, one AI session per entrant per hand, no top-ups, no humans, six-seat tables, all decisions rated |
| Agent isolation | Every prompt is the tournament prompt; none contains the experiment ID, master seed, seed key or any model ID; predispatch hidden-card check reused |
| Same-hand bust-outs | 10 placements checked against the rule; unequal (57 and 1 chips → 2nd and 3rd); equal (three 20-chip stacks → shared 4th). Earlier runs also showed three 20s sharing 3rd above a 19 in 6th |
| Equal stacks, hand-wide | A five-way bust-out of 20-chip stacks shares 2nd place |
| Hand cap | 6-hand cap, nobody all-in: invalid `hand-limit-without-elimination`, no champion, standings or diagnostic |
| Uncertified | Seat 0 always out of range (corrected), seat 1 always late (fallback_timeout): completes with `winner: null`, `standings: null`, diagnostic champion and six placements, correction and timeout diagnostics separate |
| Integrity failure | A provider-mismatched decision invalidates at once; later slots `not-played:invalid-tournament` |
| Resume | Stops after 2, 3, 5 and 8 hands, then resumes: same outcome and per-hand results as an uninterrupted run, same request count |
| Repeat execution | A completed tournament run again: identical outcome and accounting |
| Six-player tables | All tournament tables `maxSeats: 6`; heads-up championship tables remain two-seat |
| CLI | `example sit-and-go` → migrate → create → step 30 → step → step: certified, 75 hands, 1,073 requests, $0.1073 simulated, 0 held; the repeated step was identical |
| Tamper | A changed seating, button, slot list or blind level is refused by the manifest check; the frozen manifest cannot be mutated |

Unit tests additionally cover blind progression at level edges, boundary positions, two- and
three-way bust-outs with unequal and equal stacks, cap, uncertified versus integrity and
infrastructure reasons, stack/position/blind/participant/conservation tampering, interruption,
play after elimination, analysis of short-handed hands, and TableActor guards (eliminated seats are
never seated or claimable; invalid six-seat boundaries and non-elimination snapshots are refused).

## Failure injection

| Scenario | Observed result |
| --- | --- |
| Concurrent starts, same tournament | Three directors start together: exactly one runs, two are refused (`already owned`); no duplicate decision charges; certified result |
| Concurrent tournaments, one account | One tournament's cap runs out mid-play (its last hand has `fallback_budget`) → invalid, `infrastructure-fallback`, no champion; the other completes certified; account spent equals the sum of both experiments' charges; no open holds |
| Budget exhaustion at start | One-nanodollar cap: zero provider requests or charges, invalid, no champion |
| Budget exhaustion via CLI | $0.10 example cap ran out at hand 62: invalid, no champion, 0 held |
| SIGKILL mid-tournament | After four hands a worker is killed mid-hand: a second director is refused while it lives; fenced recovery charges exactly the held amount once; the four earlier hands stay complete and rated; the interrupted hand is `interrupted-trial`; no champion; another recovery changes nothing |
| Ownership loss | Lease expired during a request: exactly one request, no further dispatch, invalid after recovery |
| Real database outage | Only the disposable DB disabled and its backends terminated: dispatch stops after one request; takeover clears holds; invalid; no duplicate dispatch |
| Recording failure | Injected `hand_events` INSERT failure after three hands: zero requests for the next hand; recovery invalidates; earlier hands preserved |
| Publication failure | Injected failure publishing the match, and separately the championship: republished with no inference and unchanged accounting |
| Migration guard (direct SQL) | Refuses publication over pending hands, a championship before its match is terminal, uncertified or invalid results with a winner or standings, an unknown certification, an uncertified heads-up result, and a genuine result over an invalid recording (accepted once valid); invalid recovery publication still allowed |

## Accounting reconciliation

Every terminal tournament is checked for 0 held, all budget sessions closed and the sum of settled
requests equal to the reported charge. Completed tournaments also have 0 recovered, 0 unattributed
and 0 missing decision audits, and charges equal requests × the 100,000-nanodollar mock price.
Interrupted tournaments carry exactly one uncertain request: its full hold is charged once, never
less, and stays unattributed (Phase 1 conservative recovery). No accounting code was changed.

Pre-existing finding (not changed): when a recording failure stops a hand after a decision was
reserved but before dispatch, recovery charges that undispatched reservation in full. Baseline
`551d309` produces byte-identical numbers (3,685,100 charged, 2,085,100 recovered,
`dispatched = false`) in the unchanged heads-up path. It is conservative (overstatement only).

Existing `.arena/budget-ledger.json` remains byte-for-byte unchanged, SHA-256
`e1ad60866e4b9bd81e56bf786286b9d16b1e326053f9f21d6c434f53cdb78fdc`.

All charges above are simulated mock charges, not provider billing.

## Issues caught during incremental work

- `p.startStack!==p.net` parses as `!==`; TypeScript flagged it and it was parenthesized.
- Budget refusals and provider errors are `fallback` decisions; an early draft would have left a
  budget-exhausted tournament uncertified with a diagnostic champion. They now invalidate it, in
  code and in the migration.
- Fixture decks change with every commit (the experiment ID pins the source fingerprint). Tests that
  assumed particular deals were rewritten to assert the rules over any deck, with a final level that
  forces all-ins; 36 tournaments (12 decks × 3 policies) all finished certified within at most 37 of 80 hands.
- One full-suite run had the pre-existing ownership SIGSTOP/SIGCONT test fail with `ECONNRESET`
  under load (as recorded in Phase 2); it passed in every other run, including the final one.

No failing assertion was removed or weakened to obtain a pass.

## Acceptance and remaining limits

Verdict: **PASS for the locally verified Phase 4 mock implementation.**
Production rollout and real-agent tournaments are not certified.

- Local mock inference only; no live provider, real billing, production migration or load test.
- Strict certification is per hand: one timeout or correction leaves a live-model tournament
  uncertified, and any budget or provider-error fallback invalidates it.
- Agents see single-hand table counters and only the entrants dealt in; no blind schedule,
  tournament hand number or cross-hand memory.
- One tournament per experiment; no series, payouts or ICM. Titles are competition outcomes, not
  model-strength rankings.
- Pre-existing: conservative charging of an undispatched reservation; database-order decision lists
  in `buildTrialResult`.

## Changed files

- `PHASE4-HANDOFF.md`
- `PHASE4-VERIFICATION.md`
- `apps/arena/src/benchmark/plan.ts`
- `apps/arena/src/benchmark/result.ts`
- `apps/arena/src/benchmark/runner.ts`
- `apps/arena/src/benchmark/statistics.ts`
- `apps/arena/src/championship/director.ts`
- `apps/arena/src/championship/positions.ts` (new)
- `apps/arena/src/championship/tournament.ts` (new)
- `apps/arena/src/cli/championship.ts`
- `apps/arena/src/table/TableActor.ts`
- `apps/arena/src/table/types.ts`
- `apps/arena/test/sit-and-go-helpers.ts` (new)
- `apps/arena/test/sit-and-go-postgres.test.ts` (new)
- `apps/arena/test/sit-and-go.test.ts` (new)
- `apps/arena/test/tournament-positions.test.ts` (new)
- `packages/ai/src/experiment-config.ts`
- `packages/ai/src/prompt.ts`
- `packages/db/migrations/0008_tournament_publication.sql` (new)
- `packages/db/migrations/meta/_journal.json`
