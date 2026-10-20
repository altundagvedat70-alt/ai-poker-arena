# Phase 1 reliability hardening — local handoff

Baseline: `m4/human-play`, `8cc2d13dd18561cdb1c02e367c49847c20dcb22b`.
Development branch: `codex/phase-1-reliability`.
Repository: `/Users/xelle/R/ai-poker-arena`.

Scope is Phase 1 only. No production work, deployments, paid provider calls, model changes,
poker-rule changes, UI changes, or tournament features are authorized by this change.
The final completion message identifies the tested commit. Recheck `git status` and HEAD
before continuing; do not overwrite work from another coding tool.

## Accounting and activation

Paid server runs, model checks, and paid CLI commands use the shared PostgreSQL
`openrouter` account via `PostgresBudget`. Practice uses the existing in-memory budget.
The AI package depends on a storage-neutral asynchronous budget interface, not the DB.

Migration 0005 adds accounting tables and recording validity, without initializing any
account or transferring money. Existing file ledgers are never written by paid paths.
Live readiness is false until an account is explicitly provisioned. There is no automatic
migration, reset, new allowance, or file fallback for paid execution.

An eventual operator-controlled accounting transfer requires ALL old file-ledger writers
to be stopped and their final balances reconciled first. Retain an immutable backup.
Use the explicit `budget:import` command with `BUDGET_IMPORT_DATABASE_URL`,
`--ledger <source-file>`, and `--confirm-import`. The destination is deliberately separate
from DATABASE_URL; the command does not load .env or overwrite the source. Exact repeated
imports are harmless; a different source is rejected for an existing account. This command
was not run against the existing local ledger or production.

Reservations use stable request IDs and integer nano-dollar amounts. All monetary writes
serialize on the account row. The row lock is acquired in a separate SQL statement before
reading hold totals, avoiding a stale MVCC snapshot after lock waits. Per-session and
cumulative per-decision caps are checked in the same transaction. A durable one-time
claim gates HTTP dispatch. Duplicate reservations return the same identity; duplicate
matching settlements count once; conflicting settlements are rejected.

Holds survive process death. On fenced takeover, only old sessions for the owned table
key are reconciled. Their unresolved requests are charged at the full reservation, once.
Late replies cannot refund these conservative charges; larger late charges increase the
accounted spend. Provider billing is not queried or asserted. Provider-side credit limits
remain a separate protection. Standalone paid checks persist their decision audits with
their accounting requests; they do not create rated hand results.

## Dispatch, recording, and recovery

- Competing starts/probes receive 409 while initialization/checking is in flight.
  The synchronous gate is always released on failure.
- Ownership has a monotonic local expiry beginning at request send time. Exceptions,
  expired leases, and failed fresh checks stop dispatch. Database transaction fencing
  remains in place. Recovery must finish before ownership becomes ready.
- Paid session dispatch waits for the recorder queue and verifies ownership before each
  attempt. Durable accounting must succeed before an HTTP request can be claimed.
- Recorder/accounting failures abort further paid decisions and invalidate the run.
  Existing in-flight requests can still complete or be billed.
- New persisted runs start as `recording`. Only after accounting closes and expected
  hands/participants/events/decisions are verified are they marked `valid`.
- Interrupted/failed runs are `invalid`, or remain `recording` while the DB is unavailable;
  both are excluded from finished-game review. Recovery invalidates interrupted records
  and clears their decision-rated flags. Older rows retain `legacy` status; historical
  data was not silently reclassified as newly verified.
- Practice without PostgreSQL remains available. It does not create durable rated results.
- `/api/health/live` is DB-independent liveness. `/api/health` is a compatibility alias.
  `/api/health/ready` requires healthy persistence, current ownership, initialized
  accounting, and no latched run infrastructure failure; otherwise HTTP 503.
  Readiness concerns infrastructure, not key availability or remaining credit.

## Local verification setup

A separate container `arena-phase1-pg` uses `postgres:16-alpine`, tmpfs storage, a loopback
binding on port 55439, and throwaway trust authentication. Existing containers and local
Postgres instances were not used. Every integration test creates/drops an `arena_test_*`
database there. Browser tests use only `arena_e2e` on the same disposable instance.
No dependencies were installed. All inference is local mock inference, including tests
that exercise the paid accounting path. Current results are recorded in PHASE1-VERIFICATION.md.

Do not infer production rollout readiness from local acceptance. Any production activation
needs a separate release approval and an explicitly reconciled accounting transfer.
Do not begin Phase 2 without the owner's approval.
