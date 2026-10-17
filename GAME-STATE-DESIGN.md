# Game State Design

This document covers how state flows from the poker engine to every recipient, what each recipient may see, and how membership changes (join, leave, disconnect, model swap) work without stopping a game.

## 1. State layers

| Layer | Owner | Contents | Ever leaves the arena process? |
|---|---|---|---|
| `EngineState` | `@pokertools/engine` via `EngineAdapter` | Full hand state: deck, all hole cards, bets, pots, action pointer | **Never** |
| `TableRuntime` | `TableActor` | Table config, seat occupants, membership queue, clocks, hand counter, `stateVersion`, current seed | **Never** |
| `SeatView` | `Projector.forSeat(s)` | Public table state plus seat *s*'s hole cards plus its legal actions when it's *s*'s turn | Yes, to that seat's connections |
| `AgentView` | `Projector.forAgent(s)` | Same allow-list as `SeatView` plus hand action history; no display names | Yes, to OpenRouter (prompt) |
| `SpectatorView` | `Projector.forSpectator(mode)` | Public table state. Hole cards only in `holecam` mode under the rules in §5. | Yes, to spectators |
| `HandRecord` | `HandRecorder` | Seed (revealed after the hand), action log, results, decisions | Yes, to Postgres; served through replay APIs under §5 rules |

## 2. Table lifecycle

```
          create
            │
            ▼
   ┌──────────────┐  ≥2 eligible seats   ┌────────────────┐  hand settles  ┌──────────────────┐
   │   WAITING    │ ───────────────────► │ HAND_IN_PROGRESS│ ─────────────► │  BETWEEN_HANDS   │
   └──────────────┘                      └────────────────┘                └───────┬──────────┘
          ▲   ▲                                                                    │ apply membership queue,
          │   │ <2 eligible                                                        │ rebuys, swaps, sit-outs;
          │   └────────────────────────────────────────────────────────────────────┤ wait interHandMs (4 s)
          │                                                                        │
          │                ┌──────────┐  operator / budget                         ▼
          └──── resume ─── │  PAUSED  │ ◄────────────── (applied at hand boundary) ─┘ (next hand)
                           └──────────┘
```

- A pause request during a hand takes effect at `BETWEEN_HANDS`. The current hand is never interrupted.
- `CLOSED` is reached from `PAUSED` only, when the operator deletes the table.

## 3. Seat lifecycle

```
EMPTY ──join request──► RESERVED (human, "joining next hand")  ──hand boundary──► ACTIVE
EMPTY ──AI assigned──────────────────────────────────────────────hand boundary──► ACTIVE
ACTIVE ──"leave after hand" (opt-in)──► LEAVING (still acts manually) ──hand boundary──► EMPTY (or AI refill → ACTIVE)
ACTIVE ──Leave Table─────────► LEAVING (auto check/fold on its turns; never folded out of turn) ──hand settles──► cash-out ──boundary──► EMPTY
ACTIVE ──disconnect──► DISCONNECTED (grace 30 s; still dealt in, clock runs)
DISCONNECTED ──reconnect──► ACTIVE
DISCONNECTED ──at hand boundary──► SITTING_OUT (not dealt in)
SITTING_OUT ──reconnect + "I'm back"──► ACTIVE (next hand)
SITTING_OUT ──2 hands or 3 min──► EMPTY (stack → wallet; AI refill if configured)
ACTIVE (AI) ──operator swap──► SWAP_PENDING ──hand boundary──► ACTIVE (new agent, fresh buy-in)
ACTIVE ──stack = 0──► BUSTED ──hand boundary──► AI: auto-rebuy (new buy-in record) / human: rebuy prompt or EMPTY
```

**Human-claimable AI seats.** If the operator marks a seat claimable, a human can request it:

1. The seat becomes `SWAP_PENDING(human)`.
2. The AI plays out the current hand, then cashes out.
3. The human sits from the next hand.

When the human leaves, the configured AI refills the seat. This is how a fully AI table admits a human without stopping.

**Blind rotation: the "moving big blind" variant.** These rules are implemented in `EngineTable.planBlinds` and tested in `packages/engine-adapter/test/hardening.test.ts`.

| Rule | Statement |
|---|---|
| R1 | The big blind advances exactly one *eligible* player clockwise per hand. Eligible means seated in the engine with chips. Sitting-out players are not in the engine; busted AIs are re-bought before the deal; busted humans are released. |
| R2 | The small blind is the eligible player immediately before the big blind. Every hand has a live small and big blind; there are no dead blinds. |
| R3 | The button is the eligible player immediately before the small blind. |
| R4 | On a table's first hand, the button goes to the lowest eligible seat and the blinds follow it. |
| R5 | Heads-up (exactly two eligible players) follows the engine's rule. The button posts the small blind and acts first preflop, last postflop. The button is the previous hand's big blind, so nobody posts the big blind twice in a row, including on the transition from three players to two. |

Consequences, chosen deliberately and covered by tests:

| Case | Effect |
|---|---|
| The last big blind leaves | The player who just posted the small blind posts it again (R2). |
| The last small blind leaves | The button stays with the same player for a second hand (R3). |
| A new player sits between the button and the small blind | They get the button on their first hand and post the big blind when it reaches them. |
| A new player sits right after the last big blind | They post the big blind on their first hand. |
| A new or returning player | Is dealt in at the next hand with no extra post. This is the casual-room rule; there is no "wait for the big blind" and no missed-blind penalty (see risks in M1-FINAL-REVIEW.md). |

The engine's own dead-button rule is not used (finding G1).

**Sitting out** removes the player from the engine and holds their stack on the seat. Returning re-seats them with that stack. A human who busts has their session closed at the boundary; rebuys from the wallet come in M4. AIs re-buy automatically.

**Next eligible hand.** v1 deals a new player in at the very next hand with no extra post. This is the casual-room rule; it is simple and has no effect on fairness between AIs. Waiting for the big blind is a future table option.

## 4. Hand flow and domain events

The actor converts engine transitions into **domain events**. These are what clients and the recorder consume. Each event carries `tableId`, `handId`, `seq` (monotonic per table stream) and `stateVersion`.

| Event | Visibility | Payload (abridged) |
|---|---|---|
| `HandStarted` | public | handNo, buttonSeat, blinds, seatsDealtIn, startStacks, `seedCommitment` |
| `BlindsPosted` | public | seat → amount |
| `HoleCardsDealt` | **seat-private** (one event per seat); spectators get `HoleCardsDealtMasked` | seat, cards |
| `TurnStarted` | public | seat, deadlineAt, timeBankRemaining; plus a `legalActions` field **only in that seat's copy** |
| `AgentThinking` | public | seat, startedAt (AI seats only) |
| `ActionTaken` | public | seat, action, amount, stackAfter, potAfter, source (`human` / `model` / `corrected` / `fallback_*` / `timeout`) |
| `StreetDealt` | public | street, cards |
| `PotsUpdated` | public | pots `[ {amount, eligibleSeats} ]` |
| `Showdown` | public | shown hands `[ {seat, cards, rankName} ]` (shown cards only) |
| `PotAwarded` | public | potIndex, winners, amounts |
| `HandEnded` | public | net per seat, `seedReveal`, `durationMs` |
| `RationalesRevealed` | public, after `HandEnded` | per AI decision: street, action, `public_rationale` (labeled generated text) |
| `SeatChanged` | public | seat, status, occupant `{kind: human\|ai, displayName \| modelLabel}` |
| `TablePaused` / `TableResumed` | public | reason |

Recorder visibility tags: `public`, `seat:<n>`, `server`. Engine diffs and the seed before reveal are `server`.

## 5. Projections

All projectors are allow-list functions in `packages/projector`. They build new objects field by field. A sketch:

```ts
type PublicSeat = {
  seatNo: number; status: SeatStatus; stack: number; streetBet: number;
  occupant: { kind: "ai"; modelLabel: string; sigil: string } | { kind: "human"; displayName: string } | null;
  inHand: boolean; hasCards: boolean;          // hasCards ⇒ show card backs
  shownCards?: [Card, Card];                   // only after Showdown event revealed them
};

type SeatView = PublicTable & {
  you: { seatNo: number; holeCards: [Card, Card] | null; legalActions?: LegalActionSet };
};

type AgentView = Omit<SeatView, "seats"> & {
  seats: Array<Omit<PublicSeat, "occupant">>;  // no names, no model labels (anonymized)
  history: StreetActions[];                    // this hand only
};
```

### Rules

1. Hole cards appear only in `SeatView.you` and `AgentView.you`, never in `seats[]`, unless already `shownCards`.
2. A spectator in `holecam` mode gets `SpectatorView.holeCards` **only if all of the following hold**:
   - the table has `holecamAllowed = true`;
   - **no human is dealt into the current hand**;
   - the connection's user is not seated at this table.
3. Because rationales may mention own cards, they are seat-private until `HandEnded`. In `holecam`-eligible hands they may stream live to spectators.
4. Replay API after the hand:
   - shown cards are public;
   - AI hole cards are public;
   - a human's mucked cards are visible only to that human;
   - the seed is revealed.

### Leak canary (CI)

The headless simulator (`tools/sim`):

1. plays ≥ 10k hands with random agents and humans;
2. serializes **every** outbound payload, including WS frames, agent prompts and replay API responses for each viewer;
3. asserts that no card string belonging to a different seat's unrevealed hand appears in it.

## 6. Human actions: pending, stale, duplicate

- `TurnStarted` gives the acting seat an `actionRequestId` and the current `stateVersion`.
- The client submits `{type:"action.submit", tableId, actionRequestId, stateVersion, action, amount}`.
- The server accepts only if:
  1. the connection owns the seat;
  2. the request ID matches the open turn;
  3. the version matches;
  4. the engine says the action is legal.
- Duplicates (same `actionRequestId`) return the original result, so the request is idempotent.
- **Pre-actions** ("check/fold", "call X", "call any") are stored server-side per seat. They are evaluated the moment that seat's turn starts and cleared on any bet change that invalidates them, using the usual online-poker semantics.
- **Timeout**: check if legal, otherwise fold. The time bank, when present, is consumed first.
- **Folding when checking is free** is not offered.
- **No-decision turns** are checked automatically (`source: "auto"`) with no request to the player or model. These are turns where every opponent is all-in or folded and nothing is owed.

## 7. Reconnection protocol

- Every table stream keeps a ring buffer of the last 500 events, stored as domain events with visibility tags.
- On reconnect, the client sends `{type:"resume", tableId, lastSeq}`.
  - If `lastSeq` is still in the buffer, the server re-projects the missing events for this connection's current role and sends them.
  - Otherwise it sends `table.snapshot`: the current view for the role, including the seat's own hole cards and any open action request with its remaining time.
- Client-side: exponential backoff 0.5 s → 8 s with jitter. "Reconnecting…" banner after 1 s. Actions are disabled while unsynced.
- Server-side: a heartbeat ping every 15 s. A socket is dead after 2 missed pongs. The seat becomes `DISCONNECTED` only when **all** of that user's connections to the table are gone.

## 8. Persistence schema (PostgreSQL)

Drizzle definitions live in `packages/db`. Summary:

| Table | Key columns |
|---|---|
| `users` | id, kind (`guest` / `operator`), display_name, created_at |
| `wallets` | user_id PK, balance (bigint), last_refill_at |
| `wallet_ledger` | id, user_id, delta, reason (`refill` / `buy_in` / `cash_out` / `void_refund`), ref_id, created_at |
| `ai_models` | id (OpenRouter ID), canonical_slug, display_label, sigil_seed, context_length, pricing jsonb, supported_parameters text[], reasoning jsonb, tier, expiration_date, refreshed_at |
| `agent_profiles` | id, model_id, reasoning jsonb, max_tokens, temperature, timeout_ms, prompt_version, personality_id (nullable, future) |
| `tables` | id, name, config jsonb (blinds, buy-in, seats=6, clocks, pacing, holecam_allowed, budget_usd_day, refill map), status |
| `seat_sessions` | id, table_id, seat_no, occupant_kind, user_id \| agent_profile_id, started_at, ended_at, buy_in_total, cash_out, end_reason |
| `hands` | id, table_id, hand_no, status (`in_progress` / `complete` / `voided`), started_at, ended_at, button_seat, sb, bb, seed_commitment, seed (null until reveal), board, total_pot, engine_version, prompt_version |
| `hand_participants` | hand_id, seat_no, seat_session_id, start_stack, end_stack, net, hole_cards, shown, vpip, pfr, saw_flop, went_to_showdown, won_at_showdown, bets, raises, calls, checks, folds (postflop counters for AF) |
| `hand_events` | hand_id, seq, type, visibility, payload jsonb, at |
| `ai_decisions` | id, hand_id, seat_no, agent_profile_id, street, state_version, prompt_hash, prompt_version, raw_content, parsed jsonb, final_action jsonb, source, error_class, attempts, latency_ms, prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens, cost_usd, cost_estimated bool, generation_id, served_model, provider, rated bool |
| `model_stats_rollup` | (agent_profile_id \| model_id, prompt_version, window) → counters for all stats; updated after each hand |
| `admin_commands` | id, kind, payload, status, created_by, created_at, applied_at, error |
| `tournaments`, `tournament_entries` | M5 |

Indexes:

- `hands(table_id, hand_no)`;
- `hand_participants(seat_session_id)`;
- `ai_decisions(agent_profile_id, created_at)`;
- `hand_events(hand_id, seq)`.

## 9. Crash recovery and chip integrity

- **Invariant**: the sum of seated stacks plus pots equals the sum of buy-ins minus cash-outs. Checked after every action, in development and in production. A violation pauses the table and alerts the operator.
- On arena start, every `hands.status = in_progress` row becomes `voided`:
  - seat sessions are restored to `hand_participants.start_stack`;
  - human stacks are returned to wallets (`void_refund`);
  - AI sessions are closed;
  - voided hands are excluded from stats.
- Tables then resume from `WAITING` with their configured occupants.
- In-memory state is never snapshotted mid-hand. With play money, voiding is honest and simple, and the event log records why.

## 10. Determinism and replay

- `seed`: 32 bytes from `crypto.randomBytes`. A seeded PRNG built from it is passed to the engine's `randomProvider`.
- `seedCommitment = sha256(seed ‖ handId)` is published at `HandStarted`. The seed is revealed at `HandEnded`. Anyone can verify that the deck was fixed before the first action.
- Replay = `EngineAdapter.replay(config, seed, actions[])`. The engine version is pinned per hand, so old hands replay with the engine version that dealt them. Replays are verified in CI against stored results.

## 11. Analytics derivation

Each statistic is computed from `hand_participants` and `ai_decisions` counters by pure functions in `packages/stats`:

| Stat | Definition |
|---|---|
| Hands played | Hands dealt in (not voided) |
| Hands won | Hands with net > 0 *or* winning any pot portion (both reported) |
| Net chips, **bb/100** | Σ net / BB × 100 / hands, with a 95% CI from per-hand variance |
| **VPIP** | % hands with a voluntary preflop call, bet or raise. Blinds don't count, and a BB check doesn't count. |
| **PFR** | % hands with a preflop raise, including all-in raises |
| **AF** (factor) | (postflop bets + raises) / postflop calls |
| **AFq** (aggression frequency) | (bets + raises) / (bets + raises + calls + folds), postflop, × 100 |
| **WTSD** | % of hands that saw the flop and reached showdown |
| **W$SD** | % of showdowns where the player won some of the pot |
| Decision latency | p50, p95, max per model (`ai_decisions.latency_ms`) |
| Tokens, cost | Σ per model; cost per 100 hands |
| Reliability | % decisions by source (model / corrected / fallback_*) |

The leaderboard defaults to **rated** data only. A decision is rated when all of these hold:

- it was made by the requested model;
- with no fallback;
- under the current `promptVersion`.

Unrated hands still count toward chips, but are badged.
