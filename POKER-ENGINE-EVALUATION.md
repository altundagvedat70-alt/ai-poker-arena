# Poker Engine Evaluation

**Decision:** adopt **`@pokertools/engine`** (MIT) behind a thin adapter. It has to pass an acceptance gate in M1 before any other milestone builds on it. If it fails, we fork `poker-engine-ts` and fix it. A custom engine is the last resort.

Evaluation date: 2026-10-17. Method: GitHub and npm metadata, plus reading the source of the three main candidates in shallow clones. **No candidate code was installed or executed**, because the brief says not to install dependencies yet. Runtime verification is the first task in M1.

Evidence labels:

- **Verified (source)**: confirmed by reading the code at the commit stated.
- **Reported**: a public issue or PR with a reproduction; not re-run by us.
- **Claimed**: stated in the project's README; not checked.

---

## 1. Candidates

| Candidate | Lang | License | Activity | Adoption | Src / test LOC | Verdict |
|---|---|---|---|---|---|---|
| [`@pokertools/engine`](https://github.com/aaurelions/pokertools) 2.1.0 | TS | MIT | 110 commits, 2025-11-29 → 2026-10-13; CI green on `main` | 7★, ~2.7k npm/month | ~5.1k / ~12.2k (≈424 cases) | **Selected** (gated) |
| [`poker-engine-ts`](https://github.com/Ge-limin/poker-engine-ts) 0.1.3 (required candidate) | TS | MIT | 1 squashed commit; created 2026-06-30, last push 2026-07-05 | 4★, ~400 npm/month | ~12.7k / ~11.6k (≈185 cases) | **Fallback** (fork + fix) |
| [`poker-ts`](https://github.com/claudijo/poker-ts) 1.5.0 | TS | MIT | Last release 2025-09-20 | 65★, ~1.3k npm/month | ~1.8k / ~2.8k | Rejected |
| [`texas-holdem-engine`](https://www.npmjs.com/package/texas-holdem-engine) 0.3.0 | JS | MIT for non-commercial use, paid commercial license | 2 versions | ~40 npm/month | — | Rejected (license) |
| [`brunoscopelliti/poker-holdem-engine`](https://github.com/brunoscopelliti/poker-holdem-engine) | JS | MIT | Last push 2023-01 | 123★ | — | Rejected (JS, unmaintained, bot-tournament framework) |
| [`pokersolver`](https://github.com/goldfire/pokersolver) | JS | MIT | Last push 2022-02 | 440★ | — | Hand evaluator only |
| [PokerKit](https://github.com/uoftcprg/pokerkit) | Python | MIT | Active (2026-10-12) | 506★, peer-reviewed | — | **Test oracle** (not runtime) |

---

## 2. Criteria matrix (three serious candidates)

| Criterion | `@pokertools/engine` | `poker-engine-ts` | `poker-ts` |
|---|---|---|---|
| License | MIT ✅ | MIT ✅ | MIT ✅ |
| Maintenance | Active; fixes within the last week ✅ | One-shot publish; open issues unanswered ⚠️ | Slow; critical PR unmerged for about 3 months ❌ |
| NLHE support | Yes ✅ | NL / PL / FL ✅ | NL ✅ |
| Blinds credited to preflop call | Yes, Verified (source): blinds sit in `currentBets` | **No, Reported** (issue #1: SB pays a full BB to complete; BB gets no check option) ❌ | Yes (bet is "to" amount) ✅ |
| Minimum raise | Preflop min = max(bets, BB) + BB (`dealing.ts:294`); after a raise, last full raise increment (`betting.ts:271-284`). Verified (source) ✅ | **First preflop raise sized from 0, Reported** (issue #2: raise to 300 over 100 BB → min re-raise 600, should be 500) ❌ | Any all-in raise resets `_minRaise` to its own increment, so short all-ins shrink the next minimum. Verified (source) ❌ |
| Incomplete (short) all-in does not reopen action | `reopensBetting = raiseIncrement >= lastRaiseAmount`, and a player who already acted cannot re-raise (`validation.ts:271`). Verified (source) ✅ | Explicit rule plus a dedicated test file ✅ | No reopen check. Verified (source) ❌ |
| Side pots | Dedicated `rules/side-pots.ts` plus property tests ✅ | `PotLedger` plus property tests ✅ | **All-in players dropped from pot eligibility; payouts to all-in winners discarded, Reported** (PR #18) ❌ |
| Odd-chip rule | First winner clockwise from the button, per TDA (`showdown.ts:47-69`) ✅ | Present | Clockwise after the button ✅ |
| Betting-round transitions | Explicit `street-progression.ts`, heads-up rules module ✅ | Rules-as-data reducer ✅ | `Round` / `BettingRound` classes |
| Showdown evaluation | `@pokertools/evaluator` (perfect hash plus lookup tables; 5/6/7-card) ✅ | Hand-written 7-card evaluator ✅ | Two-pair kicker bug fixed in 2025 (#15) ⚠️ |
| Determinism | Immutable reducer; injectable `randomProvider`; CSPRNG by default that **fails closed** (never falls back to `Math.random`) ✅ | Event-sourced; injectable deck ✅ | Mutable OOP; shuffle injectable through the `Deck` constructor only |
| Seat management | `SIT`, `STAND`, `SIT_IN`, `RESERVE_SEAT`, `ADD_CHIPS`, `TIMEOUT`, `TIME_BANK` actions. Mid-hand stand-up folds and keeps a zero-stack placeholder until settlement (`management.ts:73-118`) ✅ | Session lifecycle module ✅ | `sitDown` / `standUp` staged to the next hand |
| Hidden-info support | `createPublicView` masks hands and the deck. It spreads the full state, though, so **we will not rely on it**; see §4 | Selectors | None |
| Hand history | PokerStars-format export ✅ | Formatters plus event log ✅ | None |
| Test coverage | Unit, property, integration "rules audit", "security" edge cases; about 2.4× more test LOC than source ✅ | Property tests for chip conservation ✅, but no test where a blind calls preflop | Small suite |
| Integration complexity | Low: pure functions, plain JSON-able state, small API | Medium: large API surface (sessions, personas, Supabase, React adapters) | Low, but wrong |

**Why `poker-engine-ts` was not chosen even though the brief names it.** Its architecture is the most elegant of the three: event-sourced, with rules as data. But issues #1 and #2 hit **every preflop pot**: the small blind is overcharged, the big blind loses the check option, and the first re-raise is mis-sized. Its chip-conservation property tests pass anyway, because those bugs conserve chips. That is a useful lesson for our own test design (§5). It stays as the documented fallback, because both defects share one root cause (posted blinds are not counted as preflop round contributions) and look fixable in a fork.

---

## 3. Known risks of the selected engine

| Risk | Mitigation |
|---|---|
| Bus factor 1, low adoption | Pin an exact version. All engine access goes through `EngineAdapter`, so an engine swap stays contained. Keep a vendored snapshot (MIT allows it) if upstream disappears. |
| Our static reading of rule correctness may be wrong | M1 acceptance gate (§5) runs before anything else depends on the engine. |
| The monorepo also contains unrelated packages (`api`, `custody`, `sdk`) | Depend only on `@pokertools/engine`, `@pokertools/evaluator` and `@pokertools/types`. |
| `previousStates` undo stack grows inside state and holds unmasked data | The adapter disables or trims undo, and state never leaves the server process unprojected. |
| Rake, tournament and time-bank features we don't need yet | Configure rake = 0. Leave other features unused until M5. |
| CommonJS build | Fine for the Node game server. Not needed in the browser. |

---

## 4. Integration boundary (server stays authoritative)

```
                 ┌───────────────────── apps/arena (Node, authoritative) ─────────────────────┐
  intent ──────► │ TableActor ──► EngineAdapter.apply(state, action) ──► @pokertools/engine │
  (human WS or   │     │                    │                                                 │
   AI decision)  │     │            new EngineState (never serialized to clients)            │
                 │     ▼                                                                       │
                 │ Projector.forSeat / forSpectator / forAgent  (allow-list, ours)            │
                 └─────┼───────────────────────────────────────────────────────────────────────┘
                       ▼
            per-recipient payloads (WS) and AI decision contexts
```

- `EngineAdapter` (in `packages/engine-adapter`) exposes a small API:
  - `createTable`
  - `startHand({seed})`
  - `legalActions(seat)`
  - `apply(action)`
  - `sit`
  - `stand`
  - `timeout`
  - `toDomainEvents(prev, next)`
- **Projection is our code, not the engine's.** It uses an allow-list: we construct new objects field by field and never spread engine state. See [GAME-STATE-DESIGN.md](GAME-STATE-DESIGN.md#projections).
- **RNG.** At hand start we draw a 256-bit seed from `crypto.randomBytes` and pass a seeded deterministic PRNG to the engine as `randomProvider`. We commit `sha256(seed)` at hand start and reveal the seed after the hand. That gives deterministic replay and a verifiable shuffle.

---

## 5. M1 acceptance gate

The engine is accepted only when all of the following pass.

1. **Upstream suite.** It passes at the pinned version in our CI.
2. **Conformance scenarios.** We write these as data-driven tests in `packages/engine-adapter/test/conformance/`. Each one is a regression for a bug found in some candidate:
   - SB completes for exactly SB→BB; BB has a check option after limps. (poker-engine-ts #1)
   - Raise to 300 over a 100 BB → min re-raise to 500. (poker-engine-ts #2)
   - A short all-in does not reopen action for players who already acted, and does not lower the min raise. (poker-ts)
   - A 3-way all-in with unequal stacks → correct main and side pots; an all-in winner is paid. (poker-ts #18)
   - Two-pair with a board-paired third pair → the correct kicker decides. (poker-ts #15)
   - Odd chip goes to the first winner clockwise from the button.
   - Heads-up: the button posts SB and acts first preflop, last postflop.
   - Button and blinds advance correctly when a player busts or leaves.
   - Uncalled bet is returned.
   - All-in runout with no further betting.
   - A mid-hand stand-up of a player not in turn does not advance the action.
3. **Property tests** (fast-check, 10k random hands per CI run). They assert chip conservation **and** stronger invariants that would have caught the bugs above:
   - every call amount equals `currentBet − playerBet`;
   - BB can check when unraised;
   - min-raise follows the last-full-raise rule;
   - pot eligibility only shrinks by folding.
4. **Differential test against PokerKit** (Python, dev-only harness in `tools/oracle-pokerkit/`). Random seeded action sequences are replayed in both engines. Final stacks, pot breakdown and winners must match on ≥ 50,000 hands.
5. **Determinism.** Replaying `(seed, actions)` reproduces byte-identical final state.

**If the gate fails:**

1. File upstream issues.
2. If a defect is small, patch it in a fork pinned by commit.
3. If defects are structural, switch the adapter to a fork of `poker-engine-ts` with #1 and #2 fixed, and run the same gate.
4. Only if both fail, build a minimal engine on `@pokertools/evaluator`, reusing the conformance and oracle suites as its spec.

---

## 6. M1 gate results (2026-10-17)

`@pokertools/engine@2.1.0` **passed the gate**, with four engine defects worked around in `EngineTable` (`packages/engine-adapter/src/adapter.ts`). Every workaround has a regression test.

### Results

| Gate item | Result |
|---|---|
| Conformance scenarios | 30 tests in `packages/engine-adapter/test/conformance.test.ts`, all passing. They include every regression listed in §5 plus findings G1–G4 below. |
| Property tests | About 10k random hands per run (fast-check, random seeds each run). Invariants: chip conservation; call = owed (capped by stack); BB option; min-raise ≥ last full raise and ≥ BB; adapter and engine agree on out-of-range amounts; pot eligibility shrinks only by folding; per-hand nets sum to zero. One 100k-hand fuzz run was also clean. |
| PokerKit differential | 60,000 generated hands (seeds 1 and 2): **56,175 compared, 0 unexplained mismatches**. 3,825 short-blind hands were set aside (see the rule choices below), and 26 hands differed only in odd-chip assignment. Also runs at 3,000 hands in the normal test suite. |
| Determinism | Same seeds and actions produce identical events (property test). Every stored hand replays byte-identically from Postgres (`replayStoredHand`). |

### Engine defects found, and how the adapter handles them

| # | Defect (verified by running the engine) | Handling |
|---|---|---|
| G1 | **Blind rotation with empty seats.** The engine's dead-button logic moves the button one *seat index* per hand and puts the SB on the next index, which may be empty. With seats 1, 3 and 4 occupied, seat 1 posted the big blind in hands 3, 4 and 5 in a row, and half of the hands had no small blind. | The adapter plans blinds itself with a simplified moving button: the BB advances exactly one eligible player per hand, the SB is the player before the BB, and the button is the player before the SB. It then positions the engine's button so the engine posts exactly that. Heads-up keeps the engine's rule. |
| G2 | **Out-of-turn stand** (`STAND` mid-hand). If the leaver holds the highest bet and everyone else folds, the leaver's unmatched bet is refunded to them instead of going to the winner. If the hand goes on, the chips can sit on a zero-stack placeholder that is deleted at the next deal. | `stand()` refuses players dealt into the hand in progress. "Leave now" is handled by the table actor instead: it checks or folds on the leaver's turns, and the seat is released after settlement. |
| G3 | **Rebuy deadlock.** `ADD_CHIPS` defers chips to the next deal, but the deal's two-player check counts only current stacks. A busted heads-up player's rebuy can therefore never be dealt. | `rebuy()` re-seats the player at the same seat with the topped-up stack, between hands only. |
| G4 | **Fold when checking is free**, with every opponent all-in. The engine throws "Side pot has no eligible players" once both remaining bettors fold. | Folding is not offered when checking is free (PokerKit and most online rooms do the same). Turns with no real decision (check is the only sensible option) are checked automatically (`source: "auto"`). |

| G5 | **Pot fragments at folded players' levels.** The engine creates a pot boundary at every contribution level, including a folded player's. One pot with a single set of eligible players then becomes two fragments, each rounded separately, so in a multi-way split a winner can receive another winner's odd chip. Found in the M1 final review: a 3-way tie with a folded player's 100 as dead money paid 869/11833 instead of 868/11834. | After the engine settles, `enforceTdaSettlement` recomputes the TDA settlement independently: pots only at live players' all-in levels, best hand by the engine's evaluator, odd chips one at a time clockwise from the button. It corrects the stacks only when the winners and the chip total agree; any larger disagreement throws. Displayed pots merge adjacent fragments with the same eligible players. |

Two more engine behaviours are avoided rather than fixed:

- `TIMEOUT` also marks the player sitting out, so timeouts are applied as an explicit check or fold.
- The undo history chains every prior state, so a long-running table would retain all of them. The adapter rebuilds the engine from a history-free snapshot at each hand.

### Rule choices that differ from PokerKit (documented, intended)

| Situation | Arena engine (our rule) | PokerKit 0.7.7 |
|---|---|---|
| Big blind all-in for less than the BB | Callers still pay the full big blind (common casino and online rule) | Price is the amount actually posted |
| A round's first wager is an all-in for less than a full bet or raise | Does not reopen raising to players who already checked or limped (TDA rule 47) | Measures that first wager from zero, so raising reopens |
| Split pot with odd chips | Each pot is split separately; its odd chips go one at a time to winners clockwise from the button | The whole remainder goes to one winner, and pots with the same winners can be merged |
| Raise when every opponent is all-in or folded | Not offered | Not offered (aligned) |
| Fold when checking is free | Not offered | Not allowed (aligned) |

**Upstream.** By owner decision (2026-10-17), G1–G5 are not being reported to `aaurelions/pokertools` for now. The workarounds stay in the adapter.
