# Phase 3 — local verification and acceptance

Verified clean baseline: `codex/phase-2-benchmarking`,
`41ff28576bf104aac3c47bcaff69804427a132b6`.
Development branch: `codex/phase-3-heads-up-championships`.
The final conversation message identifies the final committed checkout.

## Scope and preservation

Implemented programmatic two-player cash sessions; Phase 2 paired heads-up cash benchmarks;
equal-stack heads-up elimination with hand-based blind levels; and a durable director for
single matches, best-of-N series and round-robin competitions. All game tables remain heads-up
in championship mode. New prompts explicitly identify cash versus elimination play.

The engine adapter, poker engine dependencies, accounting authority, ownership implementation,
model configuration file, public routes/authentication and UI source were unchanged. TableActor
has additive heads-up boundary snapshots and an explicit elimination flag. The flag rejects
takeovers and prevents both automatic refill paths from reseating a busted entrant. Defaults
preserve six-player cash behavior. No second engine or competing accounting system was added.

No production access, deployment, GitHub push, paid API request, dependency installation,
existing-budget change, Hunter, six-player elimination or video work occurred.

## Database migration

`0007_championships.sql` adds `championships` and `championship_matches`, both tied to the
existing immutable Phase 2 experiment. Primary keys, schedule-index validation, lifecycle
triggers and terminal hashes prevent duplicated/rewritten results. Planned unused championship
trials can become durable `not-played:*` records; started/terminal trials remain immutable.
The migration does not initialize accounts, transfer/reset balances or certify historical data.
It was applied only to disposable local test databases.

Verification used a new `arena-phase3-pg` container with the cached `postgres:16-alpine` image,
loopback port 55439, tmpfs data and disposable user `arena_phase3` with test-only trust auth.
Integration tests created/dropped separate `arena_test_*` databases. Browser tests used only
`arena_e2e` in that container. Existing containers on ports 54329 and 55433 were not used.
The temporary container is removed at completion.

## Test results

Final automated source verification: **319/319 tests passed across 34 files**, zero skipped,
55.89 seconds, with `--maxWorkers=3`. This includes the complete Phase 1/2 suites, 10 new
heads-up rule/planning/statistics tests and 14 new application/championship integration tests.
Core and web TypeScript and `git diff --check` passed.

The full Chrome browser suite passed **19/19 tests in 4.5 minutes** against the local production
web build with live inference disabled. It covers existing six-player
streaming, pause/resume/stop, reconnect/resync, private human cards, leaving/sit-out, mobile,
frozen model configuration, review and bundle secret checks. No new public championship UI is
claimed. All 16 changed tracked screenshots were restored before commit.

Commands use existing binaries, explicit disposable destinations and blank provider credentials:

```sh
TEST_DATABASE_ADMIN_URL=postgres://arena_phase3@127.0.0.1:55439/postgres \
DATABASE_URL=postgres://arena_phase3@127.0.0.1:55439/postgres \
OPENROUTER_API_KEY= OPENROUTER_API_KEY_FILE= \
ARENA_DISABLE_LIVE=1 ARENA_CATALOG_CHECK=off \
node node_modules/vitest/vitest.mjs run --maxWorkers=3

TEST_DATABASE_ADMIN_URL=postgres://arena_phase3@127.0.0.1:55439/postgres \
OPENROUTER_API_KEY= OPENROUTER_API_KEY_FILE= \
ARENA_DISABLE_LIVE=1 ARENA_CATALOG_CHECK=off \
node node_modules/@playwright/test/cli.js test

node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit --incremental false
node node_modules/typescript/bin/tsc -p apps/web/tsconfig.json --noEmit --incremental false
git diff --check
```

## Heads-up rule and fairness evidence

- Twelve consecutive TableActor hands verify alternating button/SB, the other seat as BB,
  button-first preflop action and BB-first postflop action. Every hand conserves chips.
- Illegal raises and stale turn IDs are rejected without consuming the current turn.
- Across 120 fixed-seed unequal-stack all-in cases, the public adapter conserves all 48 chips,
  preserves the unmatched 34-chip deep-stack remainder, deals river runouts, and handles splits.
  Heads-up has no three-way contested side pot; unmatched excess and short all-ins are tested.
- Reconstructed boundaries preserve exact starting stacks and scheduled button/blinds.
  An eliminated entrant stays out even if the actor reaches the next boundary: one hand,
  two original sessions, zero top-ups and no replacement session. Human claims are refused.
- Agent prompts contain only own cards/public state and no opponent model identity. The
  existing projector/strict predispatch information check and Phase 2 seed encryption are reused.
- Identical configurations/master seeds reproduce schedules/commitments. Heads-up cash swaps
  the two agents over paired seeds; elimination buttons alternate and series initial buttons
  alternate. All configurations, prompts, compute limits and deadlines are immutable snapshots.
- Completed heads-up cash and elimination hands replay with exact events, seed commitments,
  settlements and summaries under the pinned compatible engine. Phase 2 tests continue to
  reject incompatible engines/source versions and corrupted settlements.
- Ninety synthetic paired blocks (180 hands per entrant) yield 4,450 bb/100 for the fixture
  agent. Its interval equals the interval on 90 block means, not 180 independent observations;
  the paired contrast uses block differences. Insufficient samples withhold intervals.
  Elimination publishes no cash bb/100 or strength intervals. No mock strength rankings appear.

## Championship completion and failure evidence

| Scenario | Observed result |
| --- | --- |
| Two-player ArenaSession | Exactly two agents, four requested completed hands, conserved chips |
| Fixed-hand cash benchmark | Six hands / three paired blocks, exact replay, actual configuration attribution, zero held/unattributed cost |
| Best-of-three elimination | Completed series with exactly one winner per played match; a winner reaches two wins; unused hand/game slots are retired without inference |
| Round robin | Three entrants, three pairwise completed matches, every table has two seats; series points sum to three |
| Best-of early finish | Pure state test verifies two wins end best-of-three before game three; durable schedules support `not_needed` slots |
| Cash-series draw | All three four-hand cash matches complete; paired passive fixture draws are retained; tied leaders have no fabricated winner |
| Blind progression | Resuming after two verified hands carries exact stacks and applies the declared third-hand level (2/4) |
| Hand limit without bust | Invalid elimination result with no chip-leader title |
| Duplicate execution | Repeating completed benchmark/championship leaves charges and results unchanged |
| Duplicate/foreign result | Unique planned match identities and terminal SQL guards reject result rewriting/deletion or out-of-plan insertion |
| Concurrent director | A second coordinator cannot acquire the held experiment lease |
| SIGKILL after dispatch | Exactly one uncertain request is recovered at its full held value; holds clear; the match/championship is invalidated; another recovery changes nothing |
| Ownership expiration | Test forces actual lease expiration after one mock request; no second dispatch; recovery invalidates the match |
| Actual database outage | Only the disposable DB is disabled and its backends terminated; dispatch stops after one request; takeover clears holds without replay |
| Opening recording failure | Injected hand-event INSERT failure prevents the first inference request; recovery invalidates the match |
| Publication failure | Injected match-result UPDATE failure after durable hand completion is recovered/published without more inference or spend |
| Budget exhaustion | A one-nanodollar experiment cap produces zero provider requests/charges and an invalid championship with no default winner |
| Provider mismatch | Separate mismatch diagnostics, invalid match, no advancement |
| Corrected action | Positive correction rate recorded separately; strict match disqualified |
| Timeout/fallback | Timeout and fallback diagnostics retained separately; strict match disqualified |

The final full-suite mock best-of-three fixture completed **3 matches / 8 hands / 63 requests**,
with **6,300,000 nanodollars ($0.0063 simulated)** charged and **zero outstanding holds**.
Per-match surviving stacks were exactly `[0, 40]`; all recorded hands replayed identically.
The fixture also verified zero missing decision audits/unattributed cost and unchanged totals
on repeated execution. These numbers are an executed source-verification fixture, not a claim
about live model performance or actual provider billing. Exact manifests include the current
Git commit/source fingerprint; generating a new configuration after committing changes its ID.

The Phase 1 regressions additionally verify concurrent reservation caps, one dispatch claim,
idempotent duplicate settlements, conservative late-reply handling, scoped orphan recovery,
server SIGSTOP/SIGCONT fencing and recording/readiness failures. No accounting code was changed.

Existing `.arena/budget-ledger.json` remains byte-for-byte unchanged:

- totalNano: 5,000,000,000;
- spentNano: 83,802,666 ($0.083802666);
- requests: 277;
- SHA-256: `e1ad60866e4b9bd81e56bf786286b9d16b1e326053f9f21d6c434f53cdb78fdc`.

During incremental work, tests caught a malformed lineup fixture, a lazy unexecuted ownership
injection, and the second automatic refill path. Those were corrected and the full suite rerun.
A mid-run source edit also correctly triggered the pinned-version refusal; final verification
was performed with source frozen. No failing assertions were removed or weakened.

## Acceptance and remaining limits

Verdict: **PASS for the locally verified Phase 3 mock implementation.**
Production rollout and real-agent competition are not certified.

- All new benchmark/championship execution is local mock inference. Existing paid accounting
  is exercised by simulated charges; no real provider/billing or production migration was tested.
- Championship access is headless/programmatic/local CLI. Existing public six-player controls
  and UI remain unchanged; no live/public championship launch is enabled.
- Cash benchmarking uses declared equal-stack reset hands. Elimination transfers verified
  stacks between recorded single-hand tables. Persistent cross-hand agent memory is not added.
- A mid-hand crash invalidates that competition rather than automatically replaying an uncertain
  paid hand. Clean boundaries and durable unpublished match results are resumable.
- Hand-limit exhaustion, strict decision failures and recording failures never award an opponent
  a default win. Replacement competitions need a fresh immutable plan and explicit authorization.
- Cash series/round-robin titles can tie. Titles are competition outcomes, not model-strength
  rankings. Intervals depend on independent paired blocks; provider drift, correlation and
  nonrandom exclusions can bias estimates. Sample floors are not power guarantees.
- Large-schedule load testing, real-provider latency, untrusted-agent isolation, operational
  key recovery/production activation and Hunter remain outside verified scope.

Read PHASE3-HANDOFF.md for continuation commands and detailed lifecycle semantics.
Do not start Phase 4 without explicit approval.

## Changed files

- `PHASE3-HANDOFF.md`
- `PHASE3-VERIFICATION.md`
- `apps/arena/src/agents/roster.ts`
- `apps/arena/src/benchmark/plan.ts`
- `apps/arena/src/benchmark/result.ts`
- `apps/arena/src/benchmark/runner.ts`
- `apps/arena/src/benchmark/statistics.ts`
- `apps/arena/src/benchmark/store.ts`
- `apps/arena/src/championship/director.ts`
- `apps/arena/src/championship/state.ts`
- `apps/arena/src/cli/championship.ts`
- `apps/arena/src/server/ArenaSession.ts`
- `apps/arena/src/table/TableActor.ts`
- `apps/arena/src/table/types.ts`
- `apps/arena/test/championship-postgres.test.ts`
- `apps/arena/test/fixtures/championship-worker.ts`
- `apps/arena/test/heads-up-helpers.ts`
- `apps/arena/test/heads-up.test.ts`
- `package.json`
- `packages/ai/src/agent.ts`
- `packages/ai/src/experiment-config.ts`
- `packages/ai/src/prompt.ts`
- `packages/db/migrations/0007_championships.sql`
- `packages/db/migrations/meta/_journal.json`
- `packages/db/src/schema.ts`
