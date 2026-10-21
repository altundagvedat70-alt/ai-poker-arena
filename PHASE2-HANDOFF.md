# Phase 2 reproducible benchmarking — local handoff

Repository: `/Users/xelle/R/ai-poker-arena`.
Baseline: `codex/phase-1-reliability`, `23d5f6953f8d2bae2da08575165282ac2c96b30a` (verified clean).
Development branch: `codex/phase-2-benchmarking`. The completion message identifies the final commit.

The owner authorized Phase 2 only. No production access, deployment, push, paid calls,
existing-budget changes, poker-rule changes, tournament or Hunter implementation.
Recheck branch/HEAD/status before continuing with Codex or Claude Code; preserve unrelated work.

## Implemented contract

This is an additive, headless, **local-mock-only** benchmark foundation. It uses the existing
PokerAgent, AgentManager, projector, TableActor, engine, fenced HandRecorder and PostgreSQL
accounting. There are no benchmark HTTP routes, live-provider switches or UI changes.
Specialized-agent execution is not implemented; the existing DecisionMaker boundary is the
future integration point. Do not present mock results as evidence about actual models.

`planExperiment(config, privateMaster)` validates and freezes a manifest. It contains full
model descriptors, reasoning/output/temperature settings, prompt version and digest, engine
and application fingerprints, Git commit, Node version, blinds/stacks/deadlines, every seat
assignment, seed commitments, budget authorization/account, and strict-v1 eligibility policy.
The same exact configuration and master produce identical IDs, schedules and commitments.
Changing any configuration/version/authorization produces a different experiment.

The design is `reset-stacks-cyclic-six-v1`: six distinct agent identities, six rotations per
block, **one hand per rotation**, equal stacks reset for every hand, and the engine's existing
initial button/blind behavior. Every agent occupies every seat once per block. The six hands
share one private deck seed. Blocks use HMAC-derived seeds, domain-separated by experiment ID,
so revealing a block cannot reveal another experiment that reused the same master.
Cyclic rotation balances seats; it does not cover all opponent-order permutations or simulate
deep cash-game trajectories. No poker engine or TableActor logic was changed.

Manifest and terminal trial records are immutable in PostgreSQL, with SQL triggers, hashes,
unique schedule/result identities and a unique budget authorization. Reusing an authorization
with another manifest cannot reset its cap. Private masters are AES-256-GCM encrypted with an
external seed key and experiment-ID AAD. Back up that key separately; it is required to resume.
Agents receive only their existing projected AgentView and normal poker prompt. Neither
opponent identities, prior-rotation results, DB handles, manifest, seed nor key is passed to
them. A strict outbound information check rejects detected hole-card leaks before HTTP dispatch.
Agents are trusted in-process PokerAgent instances; no untrusted plugin/process sandbox exists.

Generic history and owner-review routes exclude benchmark hands **even after completion**.
The operator-only benchmark store/report/CLI is the access path. Seed release requires all six
slots in the requested block to be terminal (complete or invalid). Raw hand recording remains
private backend storage; a database administrator/coordinator is trusted and can access it.

## Recovery and accounting

The coordinator owns `benchmark:<experimentId>` using the unchanged Phase 1 TableLease.
Every dispatch waits for prior recording and decision-audit writes, checks ownership, reserves
through PostgresBudget and claims that reservation exactly once. The runner has no provider
URL/key option: it starts its own loopback mock. Mock costs are simulated, not actual charges.

Budget sessions optionally bind to an experiment. The account row lock serializes a check of
the existing global account, session cap, cumulative decision cap, **and experiment cap across
all sessions and recovered requests**. A new session or restart does not reset this ceiling.
Experiments share the existing account authority; caps are ceilings, not earmarked funding.
Migrations and manifest creation do not initialize accounts or transfer money. Only disposable
test accounts were initialized during verification. Do not import the real ledger for a demo.

Recovery, under the new fence, reconciles uncertain requests conservatively using Phase 1,
voids unfinished hand recordings and marks previously running trials permanently invalid.
Already completed slots remain immutable. Pending slots may continue. A possibly dispatched
slot is **never replayed automatically**, even if its hand finished just before a crash prevented
publication. Its entire paired block is excluded from rated performance. A fresh experiment
and separately authorized budget are needed to replace missing observations.
Database/recording uncertainty stops dispatch. Raw errors that might contain cards, seeds or
credentials are not printed by the new CLI/coordinator. Accounting overhead from interrupted
or unattributed decisions remains visible separately in the report.

## Rating, attribution and statistics

The actual seat-session ID, agent ID and immutable configuration digest identify a participant.
New ordinary session/review records also retain configuration hashes. Human takeover net/flags
in RunStatus now follow the dealt occupant, not the model originally assigned to that seat.
Review separates different configurations of the same model and different human sessions.
Historical identity fields remain null/legacy; no historical rows are newly certified.

strict-v1 requires complete/healthy persistence, compatible replay with matching events **and
settlements/summary**, conserved chips, exact participants/configurations, no humans, and every
non-automatic action matched to its recorded decision/state version/source. Only uncorrected
model actions with no remaining error and an exact requested/canonical served model qualify.
Corrected actions, provider mismatch/unverified provider, timeouts, fallback, unmatched actions,
incomplete recording or replay/configuration failures exclude the whole six-rotation block.
Harmless engine `auto` checks require no model decision. Benchmark decision `rated` flags start
false and become true only after all six rotations pass. A trial's `rated` result field means
hand eligibility; experiment analytics additionally require the entire block to qualify.
Legacy decision-local rated flags are not experimental certification.

Performance statistics (net chips, bb/100, VPIP, PFR, aggression, showdown) use only fully eligible
blocks. Uncertainty uses equally sized **block means**, and paired comparisons use differences
of those means. Conservative two-sided 95% Student-t intervals use upward-rounded critical
values and df30 for larger samples. Intervals are withheld below the declared thresholds
(minimum 30 blocks and 180 hands per agent). This is a sample floor, not a power guarantee.
Intervals are pointwise, not simultaneous multiple-comparison claims. No rankings are emitted.

VPIP/PFR divide by dealt eligible hands. Aggression factor is (bets+raises)/calls;
aggression frequency is (bets+raises)/(bets+raises+calls+folds), excluding checks.
WTSD divides showdowns by flops seen; W$SD divides showdown wins by showdowns.
Zero denominators yield null. Latency uses mean and nearest-rank p50/p95. Diagnostics and
cost/decision/cost per 100 hands use all completed trials, including excluded ones; their
denominators intentionally differ from eligible performance hands. Partial interrupted trial
costs remain in the separate accounting totals. Charges use integer nanodollar settlements.

Shared seeds pair observations; they do not make hands independent or outcomes equivalent.
Inference/actions may change boards reached and conditional opportunities. Block intervals
assume independent blocks; provider drift/temporal correlation and nonrandom exclusions can
invalidate that assumption or bias estimates. Reproducible decks do not make live LLM output
deterministic. Live inference, real billing, statistical power and specialized agents remain
unvalidated/unimplemented here. Do not enable paid benchmarking without separate authorization.

## Local commands and continuation

Use existing dependencies; no installation is needed. Never load a production .env.

```sh
node --import tsx apps/arena/src/cli/benchmark.ts example > /private/tmp/benchmark-config.json
# Edit the local example's name, unique authorization, disposable account and sample size.
# It captures the current commit/source version; generate it after finalizing the checkout.
node --import tsx apps/arena/src/cli/benchmark.ts migrate
node --import tsx apps/arena/src/cli/benchmark.ts create /private/tmp/benchmark-config.json
node --import tsx apps/arena/src/cli/benchmark.ts step <experiment-id> 6
node --import tsx apps/arena/src/cli/benchmark.ts report <experiment-id>
node --import tsx apps/arena/src/cli/benchmark.ts reveal <experiment-id> 0
```

Except `example`, these require explicit `BENCHMARK_DATABASE_URL`, restricted to loopback and
an `arena_benchmark_*` or `arena_test_*` database. Migration is an explicit command, not a silent
side effect. Account initialization is also separate and explicit; a missing account prevents
execution. Create needs private 64-character hex `BENCHMARK_MASTER_SEED` and `BENCHMARK_SEED_KEY`
environment values; execution/reveal need only the seed key. Do not paste/commit their values
or place them in command arguments. The CLI never reads DATABASE_URL or automatically loads .env.
Exact engine/application/commit/Node compatibility is checked before any session or spending.
Do not change source/commit mid-experiment; reconstruct the pinned version to resume it.

See PHASE2-VERIFICATION.md for executed checks, boundaries and failure-injection evidence.
Do not begin Phase 3 without explicit owner approval.
