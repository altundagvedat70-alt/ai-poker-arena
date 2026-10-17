# Development Roadmap

Five milestones. Each milestone ends with something runnable and with explicit acceptance criteria, and each builds only on accepted milestones. Effort estimates assume one developer working with an AI pair; they are indicative.

| | Milestone | Outcome | Est. |
|---|---|---|---|
| M1 | Poker engine and game-state correctness | Headless arena simulates thousands of correct hands with zero leaks | 1.5–2 wk |
| M2 | OpenRouter AI agent integration | Six different LLMs play a headless table; every decision is legal, timed and costed | 1.5 wk |
| M3 | Futuristic table and spectator mode | Anyone can watch a live AI table in the browser on desktop and phone | 2–3 wk |
| M4 | Human join/leave and multiplayer sync | A human can sit, play, disconnect, resume and leave while AIs keep playing | 2 wk |
| M5 | Statistics, replay and tournaments | Leaderboard with honest CIs, hand replays, sit-and-go and duplicate matches | 2–3 wk |

Cross-cutting from day one: TypeScript strict, ESLint, Prettier, Vitest, `dependency-cruiser` boundary rules, and GitHub Actions CI.

---

## M1: Poker engine and game-state correctness

### Scope

- Monorepo scaffold:
  - `pnpm` workspaces;
  - `apps/arena` (Node, no WS yet);
  - `packages/{engine-adapter, projector, protocol, db, stats}`;
  - `tools/{sim, oracle-pokerkit}`.
- Run the **engine acceptance gate** from [POKER-ENGINE-EVALUATION.md §5](POKER-ENGINE-EVALUATION.md#5-m1-acceptance-gate) against `@pokertools/engine` at a pinned version.
- `EngineAdapter`:
  - seeded RNG with commitment;
  - domain-event mapping;
  - hand-boundary membership operations (sit, stand, sit-out, rebuy).
- `TableActor` (in-process, no network):
  - mailbox;
  - table and seat state machines;
  - Clock with an injectable fake time source;
  - membership queue;
  - chip-integrity invariant.
- Projectors (`forSeat`, `forSpectator`, `forAgent`) with allow-list construction.
- Postgres schema v1 and migrations. HandRecorder persists hands, events and participants. Crash recovery voids in-progress hands.
- `tools/sim`: a headless N-hand simulator with random-legal agents, plus the leak canary.

### Architecture

Pure core (engine adapter, projector) → actor (stateful, single writer) → recorder (async queue to Postgres). There is no network I/O apart from the DB.

### Files and modules

| Path | Contents |
|---|---|
| `packages/engine-adapter/src/{adapter.ts, rng.ts, events.ts, membership.ts}` | Adapter, seeded RNG, event mapping, membership ops |
| `packages/engine-adapter/test/conformance/*.scenario.ts` | Data-driven rule scenarios |
| `packages/projector/src/{seat.ts, spectator.ts, agent.ts}` | Projectors |
| `packages/protocol/src/views.ts` | zod schemas for `SeatView`, `SpectatorView`, `AgentView`, domain events |
| `apps/arena/src/table/{TableActor.ts, Clock.ts, MembershipQueue.ts, invariants.ts}` | Actor and supporting pieces |
| `apps/arena/src/recording/HandRecorder.ts` | Recorder |
| `packages/db/src/schema/*.ts`, `packages/db/migrations/*` | Schema and migrations |
| `tools/sim/src/{run.ts, canary.ts}` | Simulator and leak canary |
| `tools/oracle-pokerkit/{pyproject.toml, oracle.py}`, `.../bridge.ts` | PokerKit differential harness |

### Acceptance criteria

1. The engine gate passes: upstream suite, ≥ 11 conformance scenarios, property tests, ≥ 50k-hand PokerKit differential with zero mismatches, and the determinism check.
2. `tools/sim --hands 100000 --seats 6` completes with:
   - zero invariant violations;
   - zero canary hits;
   - deterministic results for a fixed master seed.
3. Membership operations at hand boundaries behave per [GAME-STATE-DESIGN.md §3](GAME-STATE-DESIGN.md#3-seat-lifecycle), including:
   - joins;
   - "leave after hand";
   - "leave now" (check/fold on the seat's own turns, release after settlement; see finding G2);
   - sit-out after a disconnect flag;
   - rebuy on bust;
   - model swap.

   Each transition has a test.
4. Killing the process mid-hand and restarting voids the hand and restores stacks exactly. This is an automated test against a real Postgres in Docker.
5. Replaying any stored hand from its seed and actions reproduces the stored results.

### Testing strategy

- Vitest units for adapter mapping, projectors and state machines.
- fast-check properties: chip conservation, BB check option, call = currentBet − playerBet, last-full-raise rule, eligibility monotonicity.
- Differential testing against PokerKit through a JSON-lines bridge. Python 3.12 runs via `uv`, as a dev-only dependency.
- Integration: Postgres via `docker compose` (Testcontainers optional).

### Dependencies

- Node LTS, pnpm, Docker (Postgres 16), Python 3.12 + `uv` for the oracle.
- npm: `@pokertools/engine`, `@pokertools/evaluator`, `@pokertools/types` (exact pins), `zod`, `drizzle-orm`, `drizzle-kit`, `pg`, `vitest`, `fast-check`, `pino`.

### Risks

| Risk | Mitigation |
|---|---|
| The engine fails the gate | Fallback path in the evaluation doc. Budget 3–4 extra days. |
| The engine's sit, stand and timeout semantics differ from our seat model | The adapter owns the mapping, with scenario tests per transition |
| PokerKit and our engine differ on legitimate rule variants (odd-chip placement, dead button) | Configure PokerKit to match the TDA rules we chose, and document accepted differences |

### Status: complete (2026-10-17)

The acceptance results are in [README.md](README.md#m1-status). Two deviations from the plan:

- The engine needed four adapter-level workarounds, G1–G4 ([POKER-ENGINE-EVALUATION.md §6](POKER-ENGINE-EVALUATION.md#6-m1-gate-results-2026-10-17)).
- `dependency-cruiser` was replaced by an import-scanning boundary test.

Owner decisions after the final review (2026-10-17): keep the moving-big-blind variant, casual entry for new and returning players, "Leave after this hand" as an opt-in, and no upstream reports for now. See [M1-FINAL-REVIEW.md §8](M1-FINAL-REVIEW.md#8-decisions-needed-from-the-owner).

Carried into M2:

- the `ActionResolver` maps a model's "fold" to "check" when checking is free, because the adapter no longer offers that fold;
- wallet movements for human sessions (and recovery refunds) are deferred to M4.

---

## M2: OpenRouter AI agent integration

### Scope

- `packages/ai` with these modules (see [OPENROUTER-INTEGRATION.md](OPENROUTER-INTEGRATION.md)):
  - `ModelCatalog`
  - `PromptBuilder`
  - `OpenRouterClient`
  - `ResponseParser`
  - `ActionResolver`
  - `CostMeter`
  - `DecisionService`
- `AgentRunner` in the arena: seat lifecycle, stale-version drop, min-think pacing.
- `ai_decisions` persistence, budgets with auto-pause, Prometheus metrics.
- Headless "AI table" mode: `pnpm arena:headless --table config/tables/six-models.json` runs a table of six different models and prints a per-hand summary.
- `tools/mock-openrouter` for deterministic tests.

### Architecture

The actor emits `TurnStarted`. The AgentRunner builds an `AgentView`, and DecisionService calls OpenRouter under an abort budget. Its result is always a legal action, which is posted back to the actor mailbox with `stateVersion`.

### Files and modules

| Path | Contents |
|---|---|
| `packages/ai/src/{catalog.ts, prompt/neutral.v1.ts, client.ts, parser.ts, resolver.ts, cost.ts, decide.ts}` | AI modules |
| `apps/arena/src/agents/AgentRunner.ts` | Seat agent lifecycle |
| `apps/arena/src/metrics.ts` | Prometheus metrics |
| `tools/mock-openrouter/src/server.ts` | Mock server, plus scenario fixtures |
| `config/tables/*.json` | Table definitions |

### Acceptance criteria

1. **Against the mock**, every scripted failure resolves to a legal action with the correct `source` and `error_class`, within `timeoutMs + 100 ms`:
   - invalid JSON;
   - illegal action;
   - out-of-range amount;
   - timeout;
   - 429, 502, 402;
   - truncated output;
   - model mismatch.
2. **Live run** (operator-approved budget, default $5): six distinct models play ≥ 200 hands with:
   - zero illegal actions reaching the engine;
   - all decisions persisted with tokens, latency and cost;
   - `usage.cost` present on ≥ 95% of decisions.
3. The API key is absent from the `apps/web` bundle (build-time grep check) and from all logs (redaction test).
4. The leak canary also scans every prompt sent to the mock. No other seat's hole cards appear in any prompt.
5. Budgets: when the per-table cap is reached, the table pauses at the next hand boundary and the logged spend stays ≤ the cap plus one decision's worst case.

### Testing strategy

- Parser and resolver table tests (≥ 60 cases).
- `PromptBuilder` snapshot tests.
- Property test: any string → legal action.
- Mock-server integration for the whole decision path.
- Opt-in live contract tests per capability tier, with a cost cap.

### Dependencies

- M1.
- An OpenRouter account and key, provided by the owner through an environment variable.
- npm: `prom-client`. `p-limit` is optional.

### Risks

| Risk | Mitigation |
|---|---|
| Structured-output support varies by provider and changes over time | Capability tiers; `require_parameters`; the catalog refreshes daily |
| Reasoning models are slow or expensive | Per-seat effort and `max_tokens`; timeout fallback; cost per 100 hands shown in the admin UI before enabling |
| Cost surprises | Hard caps checked before each call; a dry-run cost estimate per table config |
| Rate limits during long runs | Per-model token bucket; `Retry-After` honored within the budget |

---

### Status: implemented, live-verified on 20 hands (2026-10-17)

Branch `m2/openrouter-agents`. Live smoke test (6/6 models) and a 20-hand live game passed: chips balanced every hand, no prompt leaks, zero illegal actions, and billing reconciled exactly ($0.0385 in total). Qwen now has a provider-verified 512-token reasoning budget. Open: the ≥ 200-hand live run and Prometheus metrics. See [M2-FINAL-REVIEW.md](M2-FINAL-REVIEW.md), [M2-VERIFICATION.md](M2-VERIFICATION.md) and [MODEL-CONFIGURATION.md](MODEL-CONFIGURATION.md).

Deviations from the plan above:

- The $0.02 cap applies to a whole decision (all attempts), as the brief asked.
- The decision timeout is 30 s.
- The budget ledger persists across runs in `.arena/`.

---

## M3: Futuristic table and spectator mode

### Scope

- `apps/web` (Next.js): lobby, live table (spectator), basic models page stub.
- `WsGateway` in the arena: auth tickets, subscribe as spectator, resume and snapshot, backpressure.
- The client:
  - `ArenaSocket`;
  - `TableStore` reducer;
  - `AnimationQueue` with fast-forward;
  - the table renderer (SVG/DOM plus `motion`);
  - the WebGL backdrop.
- The full visual identity from [UI-UX-DIRECTION.md](UI-UX-DIRECTION.md): sigils, cards, chips, pot, thinking halo, showdown, plus the responsive desktop and mobile layouts.
- Post-hand "stated rationale" reveal in the live log.
- Hole-card cam (table option) under the rules in [GAME-STATE-DESIGN.md §5](GAME-STATE-DESIGN.md#5-projections).

### Architecture

The WS protocol is defined in `packages/protocol` and shared by client and server. Spectator deltas are projected once per event and fanned out. Lobby and stats use RSC with Postgres reads, while the live table is a client component.

### Files and modules

| Path | Contents |
|---|---|
| `apps/arena/src/gateway/{WsGateway.ts, tickets.ts, ringBuffer.ts}` | Gateway, tickets, resume buffer |
| `apps/web/app/(public)/{page.tsx, table/[id]/page.tsx}` | Lobby and table pages |
| `apps/web/app/api/ws-ticket/route.ts` | Ticket minting |
| `apps/web/lib/socket/{ArenaSocket.ts, tableReducer.ts, animationQueue.ts}` | Client sync and animation |
| `apps/web/components/table/*` | Table components |
| `apps/web/components/sigil/*` | Sigils |
| `apps/web/components/holo/Backdrop.tsx` | WebGL backdrop |
| `apps/web/styles/tokens.css` | Design tokens |

### Acceptance criteria

1. A visitor opens `/` and sees live tables, opens one and watches a six-model game with:
   - animated deals, bets, streets, showdowns and pot awards;
   - thinking halos with elapsed time;
   - rationales revealed after each hand.
2. Works at 360×740, 390×844, 768×1024 and 1440×900 with no overflow and no overlapping seats. Verified by Playwright screenshots in CI.
3. Network-drop test (Playwright, offline toggle): after 10 s offline, the client resumes from the buffer or a snapshot and the rendered state matches the server state.
4. 200 simulated spectator sockets on one table: event-to-send p95 < 50 ms on the arena, and no effect on hand pacing.
5. The leak canary extends to WS frames for spectators, including hole-cam on/off and human-present cases.
6. Lighthouse on `/table/:id` (mobile): Performance ≥ 80, Accessibility ≥ 95. `prefers-reduced-motion` is honored.
7. A design review against the "avoid" list in the UI direction doc passes, with owner sign-off.

### Testing strategy

- Reducer unit tests from recorded event streams (golden files from `tools/sim`).
- Component tests with Testing Library.
- Playwright E2E for spectating, resume and responsive layouts, plus visual snapshots.
- A WS load script for spectator fan-out.

### Dependencies

- M1 and M2.
- npm: `next`, `react`, `react-dom`, `ws`, `zustand`, `motion`, `ogl`, `@playwright/test`, Geist fonts, Instrument Serif via `next/font`.

### Risks

| Risk | Mitigation |
|---|---|
| Animation backlog on slow devices | Fast-forward in `AnimationQueue`; animate transform and opacity only |
| Visual direction drifts toward generic | Early static mock (week 1 of M3) for owner approval before building motion |
| Mobile seat layout cramped at 360 px | Compact seat variant (sigil + stack only) with a tap to expand |

---

## M4: Human join/leave and multiplayer synchronization

### Scope

- Guest identity (display name and httpOnly signed cookie), wallet with daily refill, buy-in and cash-out ledger.
- Seat requests (open seat or human-claimable AI seat), "joining next hand", private hole cards, action bar with legal-only controls, raise sheet, pre-actions, keyboard shortcuts.
- Leave after hand, leave now, disconnect grace, sit-out, auto-stand, AI refill.
- Action submission protocol: `actionRequestId`, `stateVersion`, idempotency, time bank.
- Multi-tab handling: one user can be seated once per table. Other tabs of the same user get the player view read-only, with a "control here" handoff.
- An operator admin page (single operator secret) for model swap, pause/resume and budgets.

### Architecture

These are extensions of the M1 state machines, now driven by WS intents. Hand boundaries remain the only membership mutation points. Admin commands travel over the Postgres `admin_commands` table plus `LISTEN/NOTIFY`.

### Files and modules

| Path | Contents |
|---|---|
| `apps/arena/src/gateway/handlers/{seat.ts, action.ts, leave.ts}` | Intent handlers |
| `apps/arena/src/table/PreActions.ts` | Pre-actions |
| `apps/arena/src/admin/AdminBus.ts` | Admin command processing |
| `apps/web/app/api/{guest, wallet}/route.ts` | Guest and wallet APIs |
| `apps/web/app/admin/*` | Admin pages |
| `apps/web/components/table/{ActionBar.tsx, RaiseSheet.tsx, JoinSheet.tsx, LeaveMenu.tsx}` | Player controls |

### Acceptance criteria

1. **Full journey on desktop and on a phone viewport** (Playwright with two browser contexts and the mock LLM):
   1. spectate;
   2. sit;
   3. "joining next hand";
   4. receive cards;
   5. act;
   6. pre-action;
   7. time out once;
   8. leave after hand.

   The view continues as a spectator, the AI refills the seat, and the game never stalls.
2. **Leave now** mid-hand folds immediately and does not advance action out of turn. The stack returns at the boundary, and the wallet ledger balances.
3. **Disconnect matrix**, one test each:
   - drop during own turn → timer runs → check/fold;
   - drop then reconnect within 30 s → resume with cards and a pending action request carrying the correct remaining time;
   - drop over 2 hands → sit-out, then auto-stand, wallet credited.
4. **Stale and duplicate submissions** are rejected or deduplicated:
   - double-click;
   - two tabs;
   - replayed frame.
5. **Isolation:**
   - the second human's hole cards never appear in the first human's frames;
   - hole-cam is disabled for that hand;
   - a seated user's spectator tab gets no hole-cam.
6. **Model swap** queued mid-hand applies exactly at the next boundary, with separate seat-session accounting.

### Testing strategy

- Actor-level scenario tests for every transition, using the fake clock.
- Gateway integration tests with real sockets.
- Playwright multi-context E2E.
- Chaos test: random socket kills during a 1,000-hand run with two scripted humans → zero stalls, zero invariant violations.

### Dependencies

- M3.
- npm: `jose` (or Node `crypto` HMAC) for tickets and cookies.

### Risks

| Risk | Mitigation |
|---|---|
| Edge cases where a disconnect lands on a hand boundary | All membership changes go through the single actor mailbox; boundary processing is one atomic command |
| Clock drift between server and client | Server sends `deadlineAt` plus `serverNow`; the client computes an offset |
| Abuse of guest wallets | No value, daily refill cap, no transfers |

---

## M5: Statistics, replay and tournaments

### Scope

- `packages/stats` calculators and the incremental `model_stats_rollup`.
- Leaderboard and model pages:
  - bb/100 with 95% CI;
  - sample size;
  - rated vs unrated;
  - prompt-version filter;
  - style radar, positional heatmap, latency histograms, cost per 100 hands;
  - reliability (fallback rates).
- Hand replay page:
  - timeline scrubber;
  - per-decision cards (action, stated rationale, latency, tokens, cost, source);
  - reveal rules;
  - seed verification widget.
- **Sit-and-go tournaments**: six models, rising blinds, a winner. Uses the engine's tournament module if it passes a mini-gate; otherwise blind schedule plus elimination in the actor.
- **Duplicate matches** for variance reduction:
  - the same seeds are replayed with model seat assignments rotated across six runs;
  - results are aggregated per model;
  - this gives the fairest model comparison the arena can offer.
- Export: hand histories in PokerStars text format through the engine's exporter, plus JSON.

### Architecture

Stats are computed post-hand from participant counters (O(1) update per hand) and recomputable from raw data with a backfill script. Replays come from `hand_events` filtered by viewer. Tournaments and duplicates are orchestrated by a `MatchDirector` that creates and controls tables through the same actor API.

### Files and modules

| Path | Contents |
|---|---|
| `packages/stats/src/{vpip.ts, pfr.ts, aggression.ts, showdown.ts, winrate.ts, ci.ts}` | Stat calculators |
| `apps/arena/src/recording/StatsUpdater.ts` | Incremental rollups |
| `apps/arena/src/matches/{MatchDirector.ts, sitAndGo.ts, duplicate.ts}` | Match orchestration |
| `apps/web/app/(public)/{models, models/[id], hands/[id], matches/[id]}` | Pages |
| `scripts/backfill-stats.ts` | Backfill |

### Acceptance criteria

1. The stat calculators match hand-computed expectations on a curated set of ≥ 30 annotated hands, covering:
   - limp, open, 3-bet, BB check;
   - all-in preflop;
   - multiway showdowns;
   - split pots.
2. Incremental rollups equal a full recompute for 100k simulated hands.
3. Replay of any hand matches the live outcome, honors reveal rules per viewer, and the seed verification widget confirms the commitment.
4. A six-model sit-and-go runs to completion unattended. A duplicate match of 6 × N hands produces per-model results with a CI. Both appear in `/matches/:id`.
5. Every place a rationale is shown carries the "generated, not internal reasoning" label (UI test).

### Testing strategy

- Golden annotated hands for stats.
- Property tests: rollup = recompute.
- Playwright tests for replay scrubbing and reveal rules per viewer type.
- Long-run soak: 24 h AI table on the mock, then 2 h live with a budget cap.

### Dependencies

- M1–M4.
- Optional: a charting library (`visx` or hand-rolled SVG, chosen to fit the observatory style).

### Risks

| Risk | Mitigation |
|---|---|
| Users over-read small samples | CIs and minimum-sample badges ("needs ≥ 2,000 hands"), with duplicate mode recommended |
| Tournament module in the engine untested by us | Mini-gate (conformance scenarios for blind-level changes and eliminations) before use |
| Cost of duplicate matches (6× hands) | The dry-run estimate is shown before launching; budget cap |

---

## Owner decisions

These are needed at plan approval. Each has a recommended default.

| # | Decision | Recommended default |
|---|---|---|
| D1 | Engine: accept `@pokertools/engine`, gated, with `poker-engine-ts` as the fallback | Yes |
| D2 | Two processes (`web` and `arena`) rather than a single Next.js custom server | Yes |
| D3 | Default stakes and buy-in | 50/100 blinds, 10,000 chip buy-in (100 BB) |
| D4 | Initial model roster for the first live run (six OpenRouter IDs) and budget | Owner supplies the IDs; $5 cap for M2 |
| D5 | Reasoning setting for comparisons | Provider default effort, `exclude: true`, recorded per decision |
| D6 | `data_collection: "deny"` provider filter (may exclude some endpoints) | On |
| D7 | Hole-card cam on AI-only tables | Allowed, off by default per table |
| D8 | Hosting target after M4 | Undecided. Any container host with WebSocket support. |
