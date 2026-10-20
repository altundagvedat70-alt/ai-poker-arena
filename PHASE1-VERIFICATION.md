# Phase 1 local acceptance

Verdict: **PASS for local Phase 1 acceptance.** Production rollout and accounting transfer
are not authorized or performed. Phase 2 has not started.

Baseline: branch `m4/human-play`, clean HEAD
`8cc2d13dd18561cdb1c02e367c49847c20dcb22b`.
Development branch: `codex/phase-1-reliability`.

## Results

- Baseline: 257/257 Vitest tests passed against the disposable local PostgreSQL.
- Final: **278/278 tests, 30/30 files**, no skipped tests or unhandled errors;
  final full run duration 35.72 s.
- Chrome browser regressions: **19/19**, 4.6 minutes, including streaming, reconnect,
  hidden-card isolation, human gameplay, seat replacement, mobile layouts, Models,
  game review, and bundle secret checks. All games used practice/mock inference.
- Core and web TypeScript checks passed with `--noEmit --incremental false`.
- `git diff --check` passed.
- No changes to `config/models.json`, engine source, table/rule source, or web UI source.
- Browser-generated tracked screenshots were restored; no design assets are part of the patch.

All integration work used a new `arena-phase1-pg` container, `postgres:16-alpine`,
loopback port 55439, tmpfs data, and disposable `arena_test_*` databases. Browser tests
used `arena_e2e` on that same container. Existing local databases and containers were
not used or changed. No dependency installation, production access, deployment,
push, or paid provider request occurred.

The repeatable full-suite environment sets TEST_DATABASE_ADMIN_URL and DATABASE_URL
explicitly to the disposable container, clears OPENROUTER_API_KEY and
OPENROUTER_API_KEY_FILE, sets ARENA_DISABLE_LIVE=1 and ARENA_CATALOG_CHECK=off, and runs
`node node_modules/vitest/vitest.mjs run`. Paid-path tests inject localhost mock clients;
the CLI-runtime test explicitly enables its internal paid infrastructure gate only
while calling a local mock. Browser setup now respects the explicitly supplied local
admin URL rather than replacing it from .env.

## Failure injection and reconciliation evidence

| Scenario | Observed result |
|---|---|
| Overlapping HTTP starts | One session created; competitor receives 409 |
| Probe during initialization / second probe during a probe | 409, with gate released on completion/failure |
| Initialization throws | Next start succeeds; no stuck control gate |
| Thrown heartbeat | Owner immediately loses authority; loss handler fires |
| Hung heartbeat | Local monotonic expiry still removes ownership |
| Concurrent managers/sessions with $0.20 remaining | Exactly four $0.05 reservations admitted; final spend $5.00, held $0, four settlements |
| Repeated reservation | Same durable identity; only one dispatch claim succeeds |
| Twelve concurrent identical settlements | One $0.20 charge, one settled request |
| Conflicting settlement | Rejected without changing accounting |
| Repeated explicit import | No reset; a different source is refused |
| SIGKILL after durable dispatch claim | $0.40 hold survives death, becomes $0.40 conservative spend exactly once on fenced takeover |
| Recovery isolation | Another live table key's $0.30 hold survives recovery of the old key |
| Late reply after conservative recovery | Lower charge does not refund uncertain spend; larger charge is added once |
| Account-update trigger throws | Reservation/settlement transaction rolls back; existing hold remains; retry settles once |
| Opening event write fails | Zero mock provider requests; run invalid and excluded from review |
| Decision recording fails after first request | Exactly one provider request; no following paid dispatch; run invalid |
| Session DB connectivity loss during inference | Dispatch stops; incomplete results hidden before and after recovery |
| Real test-database outage | Test DB refuses connections and all its sessions are terminated; exactly one mock request, further dispatch stops, recovery clears holds conservatively |
| Missing persistence | Liveness 200, readiness 503, paid start 503 |
| Lost ownership | Readiness 503 |
| Existing SIGKILL/SIGSTOP multi-process recovery tests | All pass; deposed owner stops and cannot write after takeover |

A complete paid-path run using localhost mock inference produced:

- 3 recorded, chip-conserving hands;
- 68 mock provider requests;
- 6,800,000 nano-dollars = **$0.0068** in simulated charges;
- reported and accounted costs equal; $0 unreported and $0 outstanding holds;
- recording status `valid`, finished-game review available.

These are test charges, not real provider billing reconciliation.

Existing local `.arena/budget-ledger.json` remains unchanged:

- totalNano: 5,000,000,000;
- spentNano: 83,802,666;
- requests: 277;
- updatedAt: 2026-10-17T22:47:26.915Z;
- SHA-256: `e1ad60866e4b9bd81e56bf786286b9d16b1e326053f9f21d6c434f53cdb78fdc`.

## Changed files

- `apps/arena/src/accounting/PostgresBudget.ts`: global transactional account, durable
  reservations, dispatch claims, settlements, explicit import, scoped recovery, decision audit.
- `apps/arena/src/accounting/PaidRuntime.ts`: shared CLI accounting/persistence/lease gate.
- `apps/arena/src/cli/budget-import.ts`: explicit, no-clobber ledger import command.
- `apps/arena/src/cli/arena-ai.ts`: paid CLI paths use PostgreSQL and ownership; live gameplay records obligatorily.
- `apps/arena/src/agents/roster.ts`: asynchronous budget and dispatch-health hooks.
- `apps/arena/src/runs/RunStatus.ts`: storage-neutral budget interface.
- `apps/arena/src/recording/HandRecorder.ts`: queue health, completeness checks, validity and invalidation.
- `apps/arena/src/recording/recovery.ts`: interrupted-result invalidation.
- `apps/arena/src/server/ArenaServer.ts`: exclusive control gate, readiness, authoritative balance checks, shutdown guards.
- `apps/arena/src/server/ArenaSession.ts`: mandatory live persistence, per-attempt gating, fail-stop, durable finalization.
- `apps/arena/src/server/main.ts`: fenced accounting recovery during acquisition.
- `apps/arena/src/server/ownership.ts`: monotonic deadline, fresh dispatch checks, conservative failure handling.
- `apps/arena/src/server/probe.ts`: authoritative paid-check accounting and decision audit.
- `apps/arena/src/server/review.ts`: exclude incomplete/invalid results.
- `packages/ai/src/budget.ts`: storage-neutral asynchronous budget contract; practice behavior retained.
- `packages/ai/src/agent.ts`: await reservations/settlements; enforce dispatch-health hooks.
- `packages/db/migrations/0005_reliability.sql` and `meta/_journal.json`: additive schema, zero account seeding.
- `packages/db/src/schema.ts`: accounting tables and recording validity.
- `packages/db/src/client.ts`: bounded query/connect waits and sanitized idle-connection error handling.
- `packages/db/src/testing.ts`, `packages/db/src/e2e-db-cli.ts`, `playwright.config.ts`: enforce local test destinations and explicit overrides.
- `package.json`: explicit budget import command; no dependency changes.
- `apps/arena/test/control-reliability.test.ts`, `postgres-budget.test.ts`,
  `paid-reliability.test.ts`, `paid-runtime.test.ts`, `fixtures/budget-worker.ts`: regressions and failure injection.
- `PHASE1-HANDOFF.md`, this report: activation boundaries, evidence and continuation instructions.

## Limits and remaining risks

- In-flight HTTP calls cannot be recalled reliably; providers may bill after an abort.
  Durable holds cover uncertainty conservatively. They can overstate actual spend.
- No real provider billing or paid latency was tested; no production account was imported.
- A later production rollout needs separate approval, a backup, and an explicit final
  accounting transfer after all legacy writers are stopped. Empty accounts fail closed.
- Legacy historical rows retain their old status; the new completeness gate applies to
  new tracked runs. This does not retrospectively certify old results.
- Readiness is an infrastructure check; it does not promise available credit or a valid API key.
- PostgreSQL round trips are now part of paid dispatch. Long outages stop execution rather
  than allowing unrecorded play. An infrastructure-failed run requires recovery; it is not resumed.
- Independent public/operator authorization, benchmark-cohort corrections, tournament
  orchestration, Hunter and video production remain outside Phase 1.

For Claude Code or another Codex session, read PHASE1-HANDOFF.md first, inspect the final
commit and working tree, and wait for explicit approval before Phase 2 or production work.
