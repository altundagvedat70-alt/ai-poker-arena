# Phase 2 verification — local reproducible benchmarking

Baseline verified clean: `codex/phase-1-reliability`,
`23d5f6953f8d2bae2da08575165282ac2c96b30a`.
Development branch: `codex/phase-2-benchmarking`.
The final conversation message identifies the committed checkout and acceptance verdict.

## Boundaries and database changes

Only local development was performed. No production access, deployment, GitHub push,
dependency installation, paid inference, tournament or Hunter implementation occurred.
Engine, TableActor, poker rules, model configuration files and UI source were unchanged.

Migration `0006_benchmarks.sql` adds immutable `benchmark_experiments` and lifecycle-controlled
`benchmark_trials`, unique authorization/schedule/result identities, lookup indexes,
nullable `budget_sessions.experiment_id`, immutable budget-scope enforcement, and nullable
configuration hashes on seat sessions, participants and decisions. Existing balances and
requests are not migrated or reset. Historical configuration hashes remain null; no historical
hands are certified. The migration was applied only to disposable test databases.

Verification used the cached `postgres:16-alpine` image in a separate `arena-phase2-pg`
container: loopback port 55439, tmpfs data, disposable user `arena_phase2`, test-only trust auth.
Every integration test created/dropped an `arena_test_*` database; Chrome used only `arena_e2e`
in that same container. Existing PostgreSQL containers/ports were not used.
The temporary container is removed at completion.

The existing `.arena/budget-ledger.json` SHA-256 remained:
`e1ad60866e4b9bd81e56bf786286b9d16b1e326053f9f21d6c434f53cdb78fdc`.
No existing budget was imported or written. Test imports created new disposable accounts only.

## Executed verification

Final full suite: **295/295 tests passed across 32 files**, zero skipped, 49.88 seconds.
Local Phase 2 acceptance: **PASS**. This does not certify production rollout or real LLM performance.
Commands used
the existing installed binaries with explicit local destinations and blank provider credentials:

```sh
TEST_DATABASE_ADMIN_URL=postgres://arena_phase2@127.0.0.1:55439/postgres \
DATABASE_URL=postgres://arena_phase2@127.0.0.1:55439/postgres \
OPENROUTER_API_KEY= OPENROUTER_API_KEY_FILE= \
ARENA_DISABLE_LIVE=1 ARENA_CATALOG_CHECK=off \
node node_modules/vitest/vitest.mjs run --maxWorkers=3

TEST_DATABASE_ADMIN_URL=postgres://arena_phase2@127.0.0.1:55439/postgres \
OPENROUTER_API_KEY= OPENROUTER_API_KEY_FILE= \
ARENA_DISABLE_LIVE=1 ARENA_CATALOG_CHECK=off \
node node_modules/@playwright/test/cli.js test

node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit --incremental false
node node_modules/typescript/bin/tsc -p apps/web/tsconfig.json --noEmit --incremental false
git diff --check
```

- Chrome: **19/19 passed**, 4.6 minutes, using the local production web build and mock inference.
  Coverage includes streaming, hidden cards, pause/resume/stop, reconnect/resync, human
  takeover/leaving/sit-out, mobile layouts, frozen model selection, review and bundle secrets.
  All 17 test-generated tracked screenshots were restored; no screenshot/UI edits are included.
- Core/web TypeScript and whitespace checks passed.
- New focused checks: five planning/statistical tests, ten PostgreSQL benchmark tests and
  two additional RunStatus attribution/takeover tests. The original RunStatus test also passed.
- Existing Phase 1 regressions remain included: competing starts/probes, duplicate dispatch
  and settlement, crashed reservations, SIGSTOP/SIGCONT ownership, actual DB outages,
  recorder failures, health/readiness, and complete recorded mock sessions.
- Existing engine verification includes the 3,000-hand PokerKit differential, property tests,
  2,000-hand membership simulation and legal/conserved six-agent mock gameplay.
- CLI `example` executed successfully and produced six frozen model descriptors, local-mock
  inference, prompt/version metadata and engine/application fingerprints.

An initial sandboxed full-suite attempt could not use localhost sockets/the existing oracle
cache; it was stopped and rerun with local test permissions. An intermediate full run passed
289 tests. A subsequent run passed 293/294, with an ECONNRESET in the pre-existing ownership
test immediately after SIGCONT while browser/build verification ran concurrently. The ownership
suite then passed all three scenarios on an isolated rerun. No assertion was weakened or test
skipped to handle that transient. The final full run used reduced concurrency.

## Reproducibility and failure-injection evidence

| Check | Observed result |
| --- | --- |
| Identical configuration/master | Canonically identical experiment ID, 18-slot schedule and commitments for three blocks, even with JSON key reordering |
| Balanced seats | Each agent occupies seats 0–5 once in every block |
| Paired decks | All six rotations use the same block seed; each hand-specific commitment verifies; other blocks/experiments use different seeds |
| Immutable configuration | Nested mutation throws; changed prompt, rules, inference mode, duplicate agent IDs, weak seeds and incompatible versions are rejected |
| Durable immutability | Manifest UPDATE/DELETE, forged trial insertion, terminal-result edits, conflicting result publication and budget-scope changes are rejected |
| Authorization reuse | A new manifest cannot reuse an existing authorization to reset the experiment cap |
| Seed secrecy | Stored master is encrypted; wrong key rejected; early block release rejected after two completed rotations |
| Agent isolation | Requests contain no master/key/experiment ID or opponent model IDs; standard projection preserves only own cards/public state; detected card leaks fail before dispatch |
| Public-route isolation | Benchmark hands absent from ordinary history/detail and owner review/list APIs |
| Replay | All six completed rotations reproduce every stored event, seed commitment and participant settlement; incompatible engine ID or corrupted settlement detected |
| Attribution | Rotated results name the actual agent/session/config; six configurations of one model remain six review entries; human takeover hands accrue to the human; unclaimable seats reject takeover |
| Historical records | Legacy table validity and null configuration identities remain legacy/unknown |
| Duplicate work | Continuing a two-trial run completes only pending slots; repeating a completed experiment changes neither results nor charges; matching publication retry is harmless |
| Competing execution | Second experiment coordinator refused while the ownership lease is held |
| Concurrent budget | Thirty competing $0.02 reservations across two sessions admit exactly ten under a $0.20 experiment cap; a restart cannot reserve more; another separately authorized experiment has its own cap |
| SIGKILL after dispatch | One reservation survives worker termination; fenced takeover charges its full held amount once, clears holds and permanently invalidates that trial; another recovery changes nothing |
| Recording failure | Injected hand-event INSERT trigger stops before any inference request; recovery invalidates the slot |
| Publication failure | Injected terminal-result write failure after a durable hand preserves charged inference; recovery invalidates rather than replaying that hand |
| Actual DB outage | Connections disabled and backends terminated for only an arena_test_* DB; dispatch stops after one mock request; takeover reconciles its reservation and invalidates the slot |

Completed-block accounting matched `requestCount × 100,000` nanodollars (mock reports $0.0001
per request), with zero outstanding holds, zero missing decision audits, zero unattributed cost,
and zero aggregate net chips. Interrupted/uncertain charges remain explicitly visible in the
report's recovered/unattributed accounting fields. These are simulated costs, not provider bills.

## Statistical validation and limits

Synthetic fixtures validate a hand-calculated Student-t interval on block values [100,200,300],
and 30 blocks/180 hands per agent validate net chips, bb/100, paired difference intervals,
VPIP/PFR, aggression, showdown, cost, latency and fallback calculations. One synthetic agent
has 261,000 net chips and 1,450 bb/100; the paired contrast is 2,900 bb/100. The interval matches
the 30 block means, rather than treating all 180 correlated hands as independent observations.
Insufficient samples produce null intervals. One compromised rotation excludes all six hands
in its block while leaving diagnostic decisions/costs visible. Duplicate/foreign observations
are rejected. Mock reports explicitly identify simulated inference and emit no rankings.

See PHASE2-HANDOFF.md for exact denominators, recovery semantics and local commands.
Important limits: six-seat cyclic single-hand design; local mock execution only; pointwise
intervals conditional on independent blocks; possible provider/time correlation and selection
bias from exclusions; no prospective power guarantee; no live-model/billing validation;
trusted backend/DB operator rather than an untrusted-agent sandbox; seed-key backup required.
Legacy replays have engine-ID checks but no historical source fingerprint to recover.
Production migration/activation and Phase 3 require separate explicit approval.

## Changed files

- `PHASE2-HANDOFF.md`
- `PHASE2-VERIFICATION.md`
- `apps/arena/src/accounting/PostgresBudget.ts`
- `apps/arena/src/benchmark/eligibility.ts`
- `apps/arena/src/benchmark/plan.ts`
- `apps/arena/src/benchmark/result.ts`
- `apps/arena/src/benchmark/runner.ts`
- `apps/arena/src/benchmark/statistics.ts`
- `apps/arena/src/benchmark/store.ts`
- `apps/arena/src/benchmark/versions.ts`
- `apps/arena/src/cli/benchmark.ts`
- `apps/arena/src/recording/HandRecorder.ts`
- `apps/arena/src/recording/replay.ts`
- `apps/arena/src/runs/RunStatus.ts`
- `apps/arena/src/server/ArenaSession.ts`
- `apps/arena/src/server/history.ts`
- `apps/arena/src/server/review.ts`
- `apps/arena/test/benchmark-helpers.ts`
- `apps/arena/test/benchmark-plan.test.ts`
- `apps/arena/test/benchmark-postgres.test.ts`
- `apps/arena/test/fixtures/benchmark-worker.ts`
- `apps/arena/test/run-status.test.ts`
- `package.json`
- `packages/ai/src/experiment-config.ts`
- `packages/ai/src/index.ts`
- `packages/db/migrations/0006_benchmarks.sql`
- `packages/db/migrations/meta/_journal.json`
- `packages/db/src/schema.ts`
