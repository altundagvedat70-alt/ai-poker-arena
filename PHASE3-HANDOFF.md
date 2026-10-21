# Phase 3 — heads-up championships handoff

Repository: `/Users/xelle/R/ai-poker-arena`.
Verified clean baseline: `codex/phase-2-benchmarking`,
`41ff28576bf104aac3c47bcaff69804427a132b6`.
Development branch: `codex/phase-3-heads-up-championships`.
The final conversation message identifies the final commit and verification verdict.

Read this and PHASE3-VERIFICATION.md before continuing in Codex or Claude Code. Recheck branch,
HEAD and working tree; preserve work from other coding tools. The owner authorized Phase 3 only.
Do not start Phase 4, deploy, push, access production, spend on inference, alter existing budgets,
change model configuration files, implement Hunter, six-player elimination or video production.

## Architecture and mode boundaries

The poker engine adapter and the accounting authority were **not changed**. TableActor remains
the single owner of each hand. Existing six-player sessions and public controls keep their
defaults; no UI, public route or authentication change was made.

`ArenaSession` accepts optional `playerCount: 2 | 6` for programmatic heads-up cash sessions.
It uses the selected two frozen lineup agents, a two-seat TableActor and a new heads-up cash
prompt. The existing six-player prompt and model files remain unchanged. Rated benchmark and
championship execution uses the existing headless recorded-hand runtime, not human-play routes.
New `heads-up-cash-v1` and `heads-up-elimination-v1` prompt versions describe the actual context;
their digests are required by the manifest. Agent information still comes only from the
allow-list projector, with a strict outbound hidden-card check before dispatch.

The Phase 2 manifest/schema now also supports `rules.variant: heads-up-nlhe` and optionally
`championship`. Ordinary six-agent manifests keep their original plan design. Standalone
heads-up cash manifests require exactly two agents and use `reset-stacks-paired-heads-up-v1`.
Championship manifests use `heads-up-championship-v1`, with all match/hand slots, agent pairs,
seat positions, button positions, seed commitments, blind levels, timeouts and budget scope
fixed before play. No competing benchmarking/accounting system was introduced.

The director (`championship/director.ts`) handles scheduling, persistence and publication.
Pure state functions (`championship/state.ts`) derive progress/winners/standings from immutable
hand results. Neither implements poker rules or calls the LLM client. They invoke the existing
recorded application hand runtime, which uses PokerAgent, AgentManager, TableActor, HandRecorder,
the unchanged adapter, TableLease and PostgresBudget. Execution remains local-mock-only.

## Cash and elimination semantics

Cash benchmarks reset equal stacks for each independent hand, as in Phase 2. A paired block
contains two hands with one private deck seed and opposite agent seats. Each agent gets each
position once. `blocks` is the number of paired blocks **per match**, so a cash match has exactly
`2 * blocks` hands. The cash-match winner is determined by total net chips. A zero-net result
is a declared draw; there is no arbitrary tiebreaker or extra unplanned spending.

Elimination uses equal initial stacks and no rebuys. `blocks` is the maximum completed-hand
count per elimination match. Each successfully recorded hand transfers its verified end stacks
to the next hand. A new TableActor is created at the durable boundary with the current blind
level and explicit button/SB/BB plan, using the adapter's existing forced-position API. This
avoids altering a live engine's configuration or implementing another engine. Hand IDs and
seat-session IDs remain unique. Individual table hand numbers begin at one; the immutable
trial/match hand index is the authoritative championship hand count.

TableActor's new optional `initialStacks`/`initialBlinds` dependencies are heads-up-only.
An explicit `elimination` table flag requires two seats and `aiAutoRebuy: false`. Busted seats
are permanently blocked from both refill paths, and direct seat-change requests are refused.
The director stops at the hand boundary; the table guard also prevents re-entry if an actor
is allowed to reach another boundary. Existing cash refill behavior is unchanged.

Blind levels contain `afterHands`, `smallBlind`, `bigBlind`. They start at zero and progress
monotonically by **completed verified hands**, never elapsed time. The button alternates each
elimination hand. Initial buttons are seed-committed and alternate across games in a series.
Cash agents rotate seats across paired hands and alternate the initial seat order across games.
An odd-length elimination match/early series can have one extra button opportunity; no padding
hands are played after elimination. Shared seeds do not make poker outcomes equivalent or
independent, and reproducible decks do not make live LLM decisions deterministic.

A completed elimination match has exactly one positive-stack entrant and one zero-stack
entrant. If the declared hand limit is reached without elimination, the match is invalid with
`hand-limit-without-elimination`; a chip leader is never falsely crowned as an elimination winner.

## Championship scheduling and titles

Formats: `match` (two entrants, bestOf=1), `best-of` (two entrants), and `round-robin`
(2–16 entrants, every unordered pair plays a series). Best-of sizes are positive odd numbers
up to 15. All tables remain heads-up, regardless of entrant count. The total schedule is
limited to 60,000 planned hands. Unused slots remain durable `not-played:*` records.

A series ends when someone reaches `floor(bestOf/2)+1` match wins; later game slots become
`not_needed` without inference. If all N cash matches finish without a majority because of
draws, the series is a draw. Round-robin standings award 1 point per series win and 0.5 per
series draw, with wins/losses/draws and match wins retained. Tied leaders are listed and
`winner` is null; there is no fabricated single winner. An invalid match invalidates the
championship and prevents further paid-path play/advancement.

Championship titles/standings are competition outcomes, **not statistical model-strength
rankings**. Reports explicitly mark results simulated and emit no strength rankings.
Heads-up cash bb/100 and paired contrasts use Phase 2 statistics, with a two-hand paired block
as the uncertainty unit. The existing sample thresholds still apply (at least 30 blocks and
180 hands per agent; 90 heads-up blocks are needed for 180 hands). Elimination does not publish
cash bb/100 or strength confidence intervals because stacks/blinds change and stopping is
outcome-dependent. Corrected/fallback/timeout/provider-mismatch diagnostics stay separate.

## Durability, recovery and accounting

Migration `0007_championships.sql` adds `championships` and `championship_matches`, tied to the
existing experiment. Primary keys prevent duplicates. SQL triggers validate planned indices,
restrict lifecycle transitions, preserve terminal result hashes and reject deletion/rewrites.
The Phase 2 trial transition allows pending championship slots to be retired as `not-played:*`;
started and terminal trials cannot be erased or reused. No accounts/balances are initialized,
transferred or reset, and no historical records are newly certified.

One coordinator holds the existing `benchmark:<experiment-id>` lease. Every match and hand
shares that root experiment's original authorization and cumulative cap. PostgresBudget and
its global locking, dispatch claims, settlement idempotency and conservative recovery remain
unchanged. Competing coordinators are refused. Every request waits for healthy recording/audit
writes and fresh ownership. A budget failure cannot award a default opponent victory.

Advancement requires eligible immutable trial results, conserved exact stacks, scheduled
blinds/button, valid recordings, completed replay, closed budget sessions and no unsettled
reservations. Any corrected/fallback/timed-out/mismatched/unverified decision disqualifies the
match. There is no human takeover or mid-match model configuration update path.

Recovery cases:

- **Clean hand boundary / bounded step:** resume from the verified prefix, carry exact stacks,
  and dispatch only the next planned hand. Previously completed hands are never replayed.
- **Hand durable, match result not published:** reconstruct and publish the match idempotently
  without another inference request, after rechecking recording/accounting validity.
- **Process dies mid-hand or DB/ownership/recording becomes uncertain:** conservatively settle
  outstanding reservations under the new fence, invalidate the started trial/match/championship,
  preserve all evidence, and never retry that hand or advance an opponent by default. A fresh
  manifest with separate authorization is needed for a replacement competition.
- **Completed competition:** repeated execution changes neither its terminal result nor spend.

Retiring long unused schedules is batched in short fenced transactions to allow heartbeats.
In-flight HTTP calls may still be billed by a real provider; conservative holds can overstate
actual spending. Real billing was not queried or tested. Database administrators and backend
code remain trusted; this is not an untrusted-agent sandbox.

## Local commands

Use the existing installed runtime. Do not load production .env or actual provider credentials.

```sh
node --import tsx apps/arena/src/cli/championship.ts example elimination > /private/tmp/championship.json
# Or: example cash. Edit only the disposable local plan, unique authorization and account.
node --import tsx apps/arena/src/cli/benchmark.ts migrate
node --import tsx apps/arena/src/cli/benchmark.ts create /private/tmp/championship.json
node --import tsx apps/arena/src/cli/championship.ts step <experiment-id> 10
node --import tsx apps/arena/src/cli/championship.ts report <experiment-id>
```

Commands require explicit loopback `BENCHMARK_DATABASE_URL` naming an `arena_benchmark_*`
or `arena_test_*` database. They do not automatically load .env. Missing accounts fail closed;
do not import or alter the existing arena ledger for a demonstration. Disposable test accounts
must be explicitly provisioned separately. Create uses private 256-bit hex environment values
`BENCHMARK_MASTER_SEED` and `BENCHMARK_SEED_KEY`; execution/reveal need the seed key. Back it up
separately and never commit it or put its value in command arguments. The example contains no key.

Generate configurations after finalizing the checkout. Exact application commit/source, engine
fingerprint and Node version are pinned. Resume under that exact version rather than silently
upgrading an interrupted experiment. No live-provider option is present in the new CLI/runtime.

Phase 4 and any production migration/activation require separate explicit owner approval.
