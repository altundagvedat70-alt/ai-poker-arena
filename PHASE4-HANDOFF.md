# Phase 4 — six-max sit-and-go tournaments handoff

Repository: `/Users/xelle/R/ai-poker-arena`.
Verified clean baseline: `codex/phase-3-heads-up-championships`,
`551d309ef3fa600077db3715ebd1cb831ad1ca61`.
Development branch: `claude/phase-4-six-player-tournaments` (local commits only, not pushed).
The final conversation message identifies the final commit and verification verdict.

Read this and PHASE4-VERIFICATION.md before continuing. Recheck branch, HEAD and working tree.
The owner authorized Phase 4 only. Do not start Phase 5, deploy, push, access production, spend on
inference, alter existing budgets or model configuration, or implement Hunter, multi-tournament
series, video, Godot, spectator or graphical work without separate explicit approval.

## Architecture: one more championship format, not a second system

A sit-and-go is an immutable Phase 2 experiment with `rules.variant: "6-max-nlhe"` and
`championship: {format: "sit-and-go", bestOf: 1, mode: "elimination", levels}`. It has exactly six
agents, design `six-max-sit-and-go-v1`, one `MatchPlan` holding all six entrants, and one trial
(one hand slot) per `blocks`, which is the hand cap. The Phase 3 director runs it with the same
loop, `benchmark:<id>` lease, PostgresBudget session per hand, recovery, retirement of unused
slots and publication. Only progress and outcome dispatch on the format
(`championship/tournament.ts`); heads-up formats still use `championship/state.ts` unchanged.

Each hand is a fresh single-hand TableActor built by the existing `runTrial` from a verified
boundary: carried stacks (zero for an eliminated seat), the blind level and the blind positions.
The engine adapter, poker rules, accounting authority, ownership, model configuration, public
routes and UI are **unchanged**. No second engine or accounting path exists.

Changes to shared code are additive and gated:

- `TableActor`: six-seat boundary snapshots are accepted only on an explicit `elimination` table.
  A zero initial stack marks that seat permanently eliminated (never seated, refilled or claimable);
  3+ handed blind plans must match the surviving seats. Heads-up and cash guards are unchanged.
- `runTrial`: session IDs and the refill policy follow the seats actually dealt in;
  `HandBoundary.positions` carries the tournament's blind plan.
- `buildTrialResult`: participants are checked against the seats dealt in; sit-and-go results
  also record `positions` (button/SB/BB seats). Phase 2/3 result shapes are unchanged.
- `rotationsPerBlock`: 1 for every elimination design (was 6 for any six-max experiment).
- `analyzeResults`: sit-and-go hands may have 2–6 participants. Elimination still publishes no
  bb/100 or strength intervals.
- Prompt `six-max-tournament-v1` is new. The three existing system prompts and user messages are
  byte-for-byte identical (full SHA-256 digests are pinned in `sit-and-go.test.ts`).

## Tournament rules

- **Seats:** a seed-committed Fisher–Yates permutation of the six entrants (HMAC of the private
  master), fixed for every hand slot. The initial button is seed-committed the same way.
- **Positions:** `championship/positions.ts` reproduces the adapter's moving big blind (R1–R3)
  and the engine's heads-up rule (R5), including the exact 3→2 transition: the button becomes the
  previous big blind if that player survived; otherwise the engine's seat-index button (previous
  small blind after a 3+ handed hand, one past the previous button after a heads-up hand), or the
  next surviving seat after it. It is proven against a continuous engine table (see verification).
  Never change it without that test.
- **Blinds:** `levels` (`afterHands`, `smallBlind`, `bigBlind`) advance by completed verified hands.
  No antes, rebuys, refills or seat takeovers.
- **Elimination:** zero chips at the end of a hand is permanent; the seat stays empty.
- **Places:** survivors + 1 + the number of same-hand bust-outs who started that hand with more
  chips. Equal starting stacks share the better place (e.g. three bust-outs from 20 chips in a hand
  that leaves two survivors all finish 3rd). The last entrant with chips is the only 1st place.
- **Cap:** reaching the hand cap with several survivors is invalid
  (`hand-limit-without-elimination`). A chip leader is never crowned.

## Certification and outcomes

| Outcome | When | Published |
| --- | --- | --- |
| **Certified** (`status: complete`, `certification: certified`) | Normal completion; every played hand strict-v1 rated | Official champion and standings (`official: true`) |
| **Uncertified** (`status: complete`, `certification: uncertified`) | Normal completion, but some hand has only the agent's own decision-quality failures: `corrected`, `fallback_timeout`, `fallback_invalid` | `winner: null`, `standings: null`; the outcome is kept only under `diagnostic` |
| **Invalid** (`status: invalid`) | Anything else: interrupted or unfinished hand, recording/replay/configuration/conservation/human/provider-identity failure, budget refusal (`fallback_budget`) or provider-error fallback (`fallback_error`), stack/position/blind mismatch, play after elimination, hand cap | No champion, standings or diagnostic outcome; eliminations kept as evidence |

The Phase 3 statuses and CHECK constraints are unchanged: certification lives inside the hashed
result JSON. A budget or provider failure is infrastructure, not play, so it can never decide even
a diagnostic winner. Strict-v1 still certifies only fully rated hands, and `ai_decisions.rated`
is set only for certified hands, exactly as before. Titles are competition outcomes, not
model-strength rankings (`rankings: null`).

## Migration 0008

`0008_tournament_publication.sql` adds no tables or columns and rewrites no rows. One trigger
function guards `championships` and `championship_matches` updates:

- `complete` requires every planned hand terminal, played hands complete and strictly rated (an
  uncertified sit-and-go may instead carry only the agent's own decision-quality reasons),
  unplayed hands retired with `not-played:*` and no budget session, valid recordings and complete
  hands, and closed budget sessions with no unsettled request. A championship also requires every
  match validly terminal and all experiment sessions closed.
- Only a sit-and-go can be uncertified, and an uncertified or invalid Phase 4 result can never name
  a winner or publish standings or placements. No `invalid`/`not_needed` result can name a winner.
- `invalid` and `not_needed` stay publishable, so recovery is never blocked.

Terminal rows are already immutable (0007), so the guard applies only to new publications.

## Durability and recovery (unchanged Phase 3 semantics)

- **Clean boundary:** resume from the verified prefix with exact stacks, rotation and level;
  completed hands are never replayed. A stepped run reaches the uninterrupted run's exact outcome.
- **Hands durable, result unpublished:** republish idempotently with no further inference.
- **Mid-hand death, ownership loss, DB outage or recording failure:** fenced recovery settles the
  uncertain hold conservatively, invalidates that hand and the tournament, keeps all earlier hands
  as evidence, and never retries the hand. A replacement needs a fresh manifest and authorization.
- **Completed:** repeated execution changes neither result nor spend. A second director is refused.

## Local commands

Same disposable-database and key rules as Phase 2/3: explicit loopback `BENCHMARK_DATABASE_URL`
naming an `arena_benchmark_*` or `arena_test_*` database, no `.env`, private 256-bit hex
`BENCHMARK_MASTER_SEED`/`BENCHMARK_SEED_KEY` in the environment (never in arguments or commits),
and a separately provisioned disposable account. Never import or alter the real ledger.

```sh
node --import tsx apps/arena/src/cli/championship.ts example sit-and-go > /private/tmp/sit-and-go.json
# Edit only the disposable plan's unique authorizationId and accountId.
node --import tsx apps/arena/src/cli/benchmark.ts migrate
node --import tsx apps/arena/src/cli/benchmark.ts create /private/tmp/sit-and-go.json
node --import tsx apps/arena/src/cli/championship.ts step <experiment-id> 25
node --import tsx apps/arena/src/cli/championship.ts report <experiment-id>
```

The example's cap ($1 of mock spend) is sized for the roughly 1,000 decisions a six-max tournament
makes. Its first draft cap ($0.10) ran out at hand 62 and, correctly, produced an invalid tournament.

## Known findings and limits

- **Pre-existing, not changed:** Phase 1 recovery charges a reservation that was refused before
  dispatch (`dispatched = false`) at its full hold. Baseline `551d309` gives byte-identical numbers.
  It overstates spend and never under-counts it.
- **Pre-existing, not changed:** `buildTrialResult` lists decisions in database order, so two
  identical runs can serialize a hand's decisions differently. Each result is built and hashed once
  (an interrupted trial is invalidated, never rebuilt), so no production path is affected.
- Decks derive from the experiment ID, which pins the source fingerprint: any source change
  reshuffles every deck. Test fixtures therefore assert rules, not particular deals, and end with a
  blind level that forces all-ins.
- Agents see each single-hand table's own counter (`HAND #1`) and only the entrants dealt in; they
  are not told the blind schedule or the tournament hand number, and have no cross-hand memory.
- Strict certification is all-or-nothing per hand: one timeout leaves a live-model tournament
  uncertified. Live inference, real billing, production migration and large-scale load are not tested.
