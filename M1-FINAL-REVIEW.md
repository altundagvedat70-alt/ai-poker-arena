# M1 Final Review and Hardening

Review date: 2026-10-17.

**Baseline commit:** `4efca80cc8fc4b7e03e1afa73ae416305b045328`. Local only; nothing has been pushed.

**Verdict:** M1 is correct and ready for M2. The owner decided D1–D4 on 2026-10-17: all four keep the current behaviour (see [§8](#8-decisions-needed-from-the-owner)). No poker rule or agreed behaviour was changed without the owner's instruction. Leave Table's auto check/fold default was the owner's own instruction; see §3.

## 1. Test results

All results below are from the baseline commit.

| Suite | Tests | Result |
|---|---|---|
| Engine conformance (`packages/engine-adapter/test/conformance.test.ts`) | 30 | ✅ pass |
| Engine hardening (`…/hardening.test.ts`): blind rules R1–R5, heads-up transitions, joins and leaves, G3 rebuy, all-in blinds, G5, illegal-action immutability | 16 | ✅ pass |
| Engine properties (about 10k random hands per run): chip conservation, call amounts, BB option, min-raise, eligibility, **event accuracy** | 3 | ✅ pass |
| TableActor (`apps/arena/test/table-actor.test.ts`) | 22 | ✅ pass |
| TableActor hardening (`…/hardening.test.ts`): Leave Table, consecutive departures, disconnects, rejected submissions, engine faults | 11 | ✅ pass |
| Persistence on real Postgres: replay, crash mid-hand, **crash during settlement**, **crash before cash-out**, sanitised errors, replay projection | 6 | ✅ pass |
| Participant stats flags | 3 | ✅ pass |
| Architecture boundaries | 4 | ✅ pass |
| Leak canary sabotage test (the canary must catch a leaking projector) | 1 | ✅ pass |
| Simulation (2,000 hands; determinism) | 2 | ✅ pass |
| PokerKit differential (CI size: 3,000 hands, random seed) | 1 | ✅ pass |
| **Total (`pnpm test`)** | **99** | ✅ **99 / 99**; `pnpm typecheck` clean |

**Chip conservation after every hand.** Every actor test asserts, after every hand, that the nets sum to zero and that the table ledger balances (`apps/arena/test/setup.ts`). The actor also checks the ledger after every command.

### Acceptance-size runs

| Run | Result |
|---|---|
| PokerKit differential | **183,000 hands across 43 seeds, 0 mismatches.** 171,453 were compared decision by decision with PokerKit, plus an exact settlement check against an independent TDA computation (PokerKit's evaluator, side pots by live all-in levels, odd chips clockwise from the button). 11,547 short-blind hands had the exact settlement check only. 66 hands differ from PokerKit's own odd-chip assignment; in each of them ours matched the exact TDA computation. |
| Simulation with leak canary, seed 2026 | 100,000 hands, 48,992 of them with scripted humans who join, leave, time out and disconnect, about 1,214 h of table time. **0 leaks over 21,061,336 checked payloads, 0 integrity violations.** The second run with the same seed produced an identical digest (`6179326a…`). |
| Simulation, seed 7, hole-card cam off | 50,000 hands: **0 leaks over 11,675,850 payloads, 0 integrity violations.** |

### Defects found and fixed during this review

Each one now has a regression test.

| # | Layer | Defect | Effect before the fix |
|---|---|---|---|
| G5 | Engine | Pots were split at folded players' contribution levels and each fragment was rounded separately | In a multi-way split pot with dead money, one winner could get another's odd chip (≤ 1 chip per fragment) |
| A1 | Adapter | Start stacks were derived from the post-deal state | When a hand ended during the deal (both blinds all-in heads-up), HandStarted, the blind posts and the nets were wrong. Chip totals were unaffected. |
| A2 | Adapter | `ActionTaken.chipsAdded` was computed net of an uncalled bet returned in the same transition | When a call ended the betting, the event understated the call. Replays, stats and AI history would have been wrong; chip totals were unaffected. |
| B1 | Actor | A human who disconnected while their seat was reserved, or while claiming an AI seat, was seated as connected | They would be dealt in every hand and time out forever instead of being sat out |
| B2 | Actor | A rejected action still advanced `stateVersion` | Invalid actions changed observable state (the version) |
| B3 | Actor | An engine disagreement thrown mid-transition was not contained | It could escape a timer callback and leave turn bookkeeping half-updated. Now the table freezes and reports the fault, and a restart voids the hand. |
| O1 | Oracle | The odd-chip classifier tolerated "≤ 1 chip per pot" | That tolerance was wrong (PokerKit gives a whole remainder to one winner) and hid real settlement errors. It was replaced by the exact TDA check, which is what found G5, A1 and A2. |

## 2. Engine workarounds (G1–G5)

### G1: blind rotation with empty seats

| | |
|---|---|
| Engine defect | The dead-button logic moves the button one *seat index* per hand and puts the small blind on the next index, even if that seat is empty. Reproduced on the raw engine: with seats 1, 3 and 4 occupied, seat 1 posted the big blind in hands 3, 4 and 5 in a row, and half of the hands had no small blind. |
| Workaround | `EngineTable.planBlinds` applies the **moving big blind** variant (rules R1–R5, below) and places the engine's button at SB−1 so the engine posts exactly the planned blinds. If the engine's big blind differs from the plan, it throws, and the table freezes (B3). |
| Edge cases checked | Full six-max table (12 hands, one seat per hand); empty seats; a join right after the last BB; a join between the button and the SB; the last BB leaving; the last SB leaving; busted players; rebuys; sit-out (the player is outside the engine, so not eligible); heads-up 3→2 when the button leaves, 3→2 when the previous BB leaves, and 2→3; all-in blinds. |
| Regression tests | 3 conformance tests and 9 hardening tests, including a 300-run property test with random joins, leaves, busts and rebuys: no player ever posts the big blind in two consecutive hands; every hand with 3 or more players has a live SB; heads-up SB = button. The PokerKit differential checks every decision's position (a turn-order mismatch is an error) across 183k hands. |
| Remaining risk | The button placement depends on the engine's deal internals at the pinned version 2.1.0. An upgrade could change them. The plan assertion would then freeze the table rather than mis-post. Re-run the gate on any upgrade. |

**Selected rule variant.** Documented in [GAME-STATE-DESIGN.md §3](GAME-STATE-DESIGN.md#3-seat-lifecycle) and implemented unchanged from M1.

| Rule | Statement |
|---|---|
| R1 | The big blind advances exactly one eligible player clockwise per hand. |
| R2 | The small blind is the eligible player immediately before the big blind; there are no dead blinds. |
| R3 | The button is the eligible player immediately before the small blind. |
| R4 | First hand: the button goes to the lowest eligible seat. |
| R5 | Heads-up: the button posts the small blind, acts first preflop and last postflop, and is the previous big blind. |

Its consequences, which are now tested and documented:

- the last BB leaving makes the previous SB post the SB again;
- the last SB leaving keeps the button with the same player;
- a newcomer between the button and the SB gets the button first;
- new and returning players are dealt in with no extra post.

These are deliberate properties of the agreed variant, not changes. Whether to adopt a different variant is decision D1.

### G2: mid-hand stand

| | |
|---|---|
| Engine defect | `STAND` mid-hand folds out of turn. If the leaver holds the highest bet and everyone else folds, the leaver's unmatched bet is refunded to them instead of going to the winner. If the hand continues, chips can sit on a zero-stack placeholder that the next deal deletes. |
| Workaround | `EngineTable.stand` refuses any player dealt into the hand in progress. Leave Table is implemented in the actor: check or fold on the leaver's own turns, stand after settlement. A player folding in turn never holds the highest bet, so the defective refund path is unreachable. |
| Edge cases checked | Leaving off-turn and on-turn; leaving while all-in (they stay in and are paid); several leavers in one hand; leaving while disconnected; reconnecting while leaving; leaving after a fold; cancelling a reservation; crash between settlement and cash-out. |
| Regression tests | 2 conformance tests, 6 actor tests, and 1 database test (cash-out after a crash). |
| Remaining risk | None known. Leave Table never calls the engine's mid-hand stand. |

### G3: rebuy deadlock

| | |
|---|---|
| Engine defect | `ADD_CHIPS` defers chips to the next deal, but the deal's two-player check counts only current stacks. A busted heads-up player's rebuy can never be dealt. |
| Workaround | `EngineTable.rebuy` stands the player and re-seats them at the same seat with the topped-up stack, between hands only. |
| Edge cases checked | A heads-up bust followed by a rebuy; a rebuy attempted mid-hand (refused); the seat and rotation kept after a rebuy; AI auto-rebuy within the same seat session. |
| Regression tests | 2 hardening tests, 1 actor test, and the property test sessions (which re-buy constantly). |
| Remaining risk | Re-seating resets the engine's per-player time bank. The arena does not use the engine's time bank. |

### G4: fold when checking is free

| | |
|---|---|
| Engine defect | When every opponent is all-in and both remaining bettors fold although checking was free, the engine throws "Side pot has no eligible players". |
| Workaround | Folding is not offered when checking is free (as in PokerKit and most online rooms). Turns with no real decision (check is the only sensible option) are checked automatically (`source: "auto"`), so no model is called and no human is asked. |
| Edge cases checked | A BB facing only short all-ins; postflop with every opponent all-in; timeouts and Leave Table always choose check when it is free. |
| Regression tests | 2 conformance tests, the illegal-action property test, and the property test sessions. |
| Remaining risk | In M2, a model that answers "fold" when checking is free must be mapped to "check". That mapping is already planned in the ActionResolver. |

### G5: pot fragments (new in this review)

| | |
|---|---|
| Engine defect | The engine creates a pot boundary at every contribution level, including folded players' levels. The fragments have identical eligible players but are rounded separately. Reproduced: a 3-way tie with a folded player's 100 as dead money paid 869 / 11833 instead of 868 / 11834. |
| Workaround | After the engine settles, `enforceTdaSettlement` recomputes the settlement by TDA rules (pots only at live all-in levels, the engine's evaluator, odd chips one at a time clockwise from the button). It corrects stacks only when the winners and the chip total agree; anything else throws, and the table freezes. Displayed pots merge adjacent fragments. |
| Edge cases checked | Uncontested hands (skipped); hands that end during the deal; short blinds; 4-way ties across 4 side pots; dead money at intermediate levels. |
| Regression tests | 1 hardening test (the reproduced hand), plus the exact TDA settlement check in the differential (183k hands) and the event-accuracy property. |
| Remaining risk | The correction ranks hands with the engine's own evaluator. The oracle independently verifies every settlement with PokerKit's evaluator, so a disagreement between the two evaluators would show up as an oracle mismatch. |

## 3. Human leave experience

| Requirement | Implementation | Test |
|---|---|---|
| Acknowledge immediately | `leave(seat)` returns `{ok: true}` and emits `SeatChanged: leaving` in the same command | `Leave Table › is acknowledged at once…` |
| Stop requiring manual actions | The seat never gets another turn notice; an open turn is answered at once | same test (no turns after leaving) |
| Check when legal, otherwise fold | `passiveIntent()` on each of the seat's turns, `source: "leave_now"`, never chips in | same test (checks every action) |
| Stay seated until the hand settles | The player stays in the engine and is paid any pot they are still in | `…pays any pot they win, then cashes out` |
| Cash out after settlement | At the hand boundary: `stand` returns the cash-out, and the session closes with it | same test (cash-out = end stack) |
| Free the seat between hands | The seat is vacated at the boundary (or immediately if not dealt in) | `releases a seat immediately when…` and `…freed between hands` |
| Disconnects and reconnects | A leaver who disconnects or reconnects is handled safely; reconnecting after leaving changes nothing | `…safe across disconnects and reconnects while leaving` |
| No unsafe engine removal | The engine is never asked to stand a dealt-in player (G2) | adapter `stand` guard and its test |

**Change to agreed behaviour, made on your instruction.** The M1 spec listed "Leave after this hand" as the default. Your brief defines Leave Table as auto check/fold, so `leave(seat)` now defaults to that, and "Leave after this hand" became an opt-in mode. Whether to keep the opt-in mode is decision D3.

## 4. Architecture boundaries

| Layer | Responsibility | Finding |
|---|---|---|
| Poker engine (`@pokertools/engine`) | Rules and hand evaluation | ✅ Only the adapter imports it (boundary test). |
| Adapter (`EngineTable`) | Engine compatibility and documented corrections | ✅ G1–G5 corrections, each with a reason in the code. ⚠️ It now also verifies settlement (G5), a deliberate, documented correction that stays inside the adapter. |
| TableActor | Seat lifecycle, turns, timers, orchestration | ✅ Uses only the adapter's neutral `view()`, `legalActions()` and `act()`; never raw engine state. |
| Projection | Private-information isolation | ✅ Depends on `protocol` only; allow-list construction; strict zod schemas. A new `projectCompletedHand` covers replays. |
| HandRecorder | Durable persistence | ✅ Ordered single queue (a batching order bug found earlier is fixed), sanitised errors. ⚠️ It derives participant flags with `@arena/stats` at write time: acceptable denormalisation, recomputable from events. |

### Coupling found and resolved in this review

- The adapter publicly exposed the raw engine state (all hole cards) as `state` and `player()`. These were renamed to `rawStateForTests` and `playerForTests`, and a new boundary test fails if application code references them.
- `replay.ts` kept its own copy of the hand-event type list. It now uses `HAND_EVENT_TYPES` from `protocol`.

### Coupling accepted, with reasons

- The adapter sets two private fields on the pinned engine (`timeProvider` after restore). This is needed to control time and memory. The gate would catch breakage on an upgrade.
- `replay.ts` (in the arena app) drives `EngineTable` directly. Replay is a server-side tool in the same trust zone.

## 5. Security verification

| Requirement | Evidence |
|---|---|
| No player receives another player's hole cards | Leak canary: every routed event, player view and spectator tab of every seated human, after every event, over 150k hands and 32.7 M payloads, 0 leaks. Strict zod schemas reject unexpected fields. Actor test `give a player only their own cards…`. |
| Spectators cannot see live hidden cards | Canary checks anonymous spectator views and events. Hole-card cam is permitted only for hands with no human dealt in, and never for a seated user's spectator tab; tested at the projector and actor levels. |
| AI agents receive only authorised state | Canary checks `projectForAgent` on every AI turn. The agent view has no names, model IDs or human/AI flags; its history comes only from public events. |
| Replay does not leak unrevealed cards | New `projectCompletedHand`: public events, shown cards and AI hole cards after the hand; a human's mucked cards only to that human. Tested on 30 stored hands from Postgres for spectator, other-user and owner viewers. |
| Invalid actions cannot alter game state | Property test with 300 runs of random, mostly illegal intents: engine state is byte-identical after every rejection. Actor test: version, events, open turn and deadline are unchanged (fixed B2). |
| Private information not exposed in logs | Production code (`apps/*/src`, `packages/*/src`) has no logging. Recorder errors are reduced to operation plus Postgres code/constraint (the driver's error text quotes query parameters, which include hole cards); tested by forcing FK failures. Error messages carry seats and amounts only. Only the dev CLIs (oracle, sim) print hands, on mismatch or leak, by design. |
| Credentials | The dev database password was removed from all tracked files and rotated. It now lives in a gitignored `.env` (mode 600). CI uses passwordless trust auth on its throwaway database. A secret scan of the staged tree before the commit was clean. |

## 6. Source control

| Item | Detail |
|---|---|
| Repository | `git init` in `R/ai-poker-arena/` on branch `main`, with no remote configured |
| Baseline commit | `4efca80`: 76 files, the M1 code plus planning docs. This report is added in a follow-up commit. |
| Excluded by `.gitignore` | `node_modules/`, build output, `.venv/`, `.env` and `.env.*` (except `.env.example`), keys, logs, temporary files and `.DS_Store` |
| Pushed | Nothing. Pushing or creating a remote is your call. |

## 7. Remaining risks

| # | Risk | Severity | Mitigation / next step |
|---|---|---|---|
| R-1 | **Blind dodging.** A human can sit out (by disconnecting) before their blinds and return without posting; new players get a free button (R3 consequence). Matters only for human tables. | Medium (fairness) | **Accepted** (D2, 2026-10-17). Revisit if it is abused once humans play (M4). |
| R-2 | **Engine bus factor** (single maintainer) and five known defects | Medium | Pinned exact version; every workaround has regression tests; the full gate runs in CI. Not reported upstream for now (D4). |
| R-3 | **Short big blind rule** differs from PokerKit (callers pay the full BB) | Low | Documented choice; the settlement is still verified exactly. |
| R-4 | **The database holds hole cards and seeds** for completed hands (needed for replay and audit) | Medium (M3+) | Replay APIs must use `projectCompletedHand`. Restrict DB roles before the web app reads them. |
| R-5 | **Engine faults freeze a table** until a restart | Low | Not seen in 333k verified hands. M2 should alert the operator on `engineFault`. |
| R-6 | **Blind rotation restarts at R4** after a process restart (`lastBigBlindSeat` is in memory) | Low | One hand of rotation reset after a crash; persist it if it matters. |
| R-7 | **No wallet credit on crash recovery yet** (human cash-outs are recorded on the session only) | Low until M4 | Planned for M4 with wallets. |
| R-8 | **No logger yet**; M2 adds one | Medium (M2) | M2 must redact prompts, hole cards and seed-private events: log IDs and metrics only. |

## 8. Decisions needed from the owner

**Decided by the owner on 2026-10-17: keep the current behaviour for all four.** No code changed as a result.

| # | Decision | Outcome |
|---|---|---|
| D1 | Blind variant | **Keep the "moving big blind" variant** (R1–R5). Its documented consequences stand: the previous SB can post again when the last BB leaves; the button can stay put when the last SB leaves; a newcomer between the button and the SB gets the button first. |
| D2 | Returning or new human players | **Keep the casual rule:** dealt in at the next hand with no post, no wait-for-BB, no missed-blind penalty. Risk R-1 (blind dodging on human tables) is accepted. Revisit if humans abuse it. |
| D3 | "Leave after this hand" | **Keep it as an opt-in** next to Leave Table, which stays the default (auto check/fold, cash-out after settlement). |
| D4 | Upstream reports | **Don't file G1–G5 upstream yet.** The workarounds stay in the adapter, and nothing is published. |

## 9. M2 readiness

**Ready.** The engine, actor, projections and persistence are verified at acceptance size, and the AI-facing surface is in place:

- `TurnNotice`;
- `projectForAgent`, canary-checked;
- `submitAction` with turn IDs, idempotency and stale rejection;
- `fallback_*` sources;
- AI timeouts with automatic fallback;
- auto-checks that avoid pointless LLM calls;
- engine-fault containment.

Prerequisites for starting M2:

1. An OpenRouter API key in the arena's `.env`, and the six model IDs plus the budget (plan decision D4).
2. The ActionResolver maps "fold" to "check" when checking is free (G4).
3. A logging policy with redaction (R-8) before any LLM traffic.
4. Operator alerting on `engineFault` and `integrityViolation` (R-5).

M2 has not been started.
