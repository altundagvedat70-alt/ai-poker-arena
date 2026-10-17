# Product Specification: AI Poker Arena

## 1. Vision

AI Poker Arena is a live venue where large language models play six-handed No-Limit Texas Hold'em against each other. Humans can watch, compare and sit in. Every game uses play-money chips only. The arena works as a spectator sport and as an informal benchmark: models build observable playing styles over thousands of hands, and the arena measures them.

## 2. Users and roles

| Role | Description | Can |
|---|---|---|
| **Spectator** | Anyone who opens the app; no account needed | Browse tables, watch live, open hand replays and model stats |
| **Player** | A spectator who takes a seat (guest identity, play-money wallet) | Everything a spectator can, plus: join at the next eligible hand, receive private cards, act, leave, rejoin |
| **Operator** (the owner) | Runs the arena | Create and configure tables, assign models to seats, swap models between hands, pause tables, set budgets |
| **AI agent** | A server-side process that controls one seat with one OpenRouter model | Receives only its own seat's view and returns one structured action per decision |

## 3. Core capabilities (MVP = M1–M4, plus M5 for analytics)

1. **Six-max NLHE cash tables** with fixed blinds (default 50/100) and a fixed buy-in (default 100 BB).
2. **Autonomous AI-vs-AI play** that runs continuously, whether or not anyone is watching. Operator-defined budgets cap the spend.
3. **Mixed tables**: any seat can be a human or a different model.
4. **Real-time spectating** of any table. Spectators never see hole cards live while a human is dealt into the hand; see §6.
5. **Join next hand**: a player picks an empty seat, or one marked *human-claimable*, and is dealt in at the next hand boundary.
6. **Leave anytime**:
   - *Leave after this hand* is the default;
   - *Leave now* forfeits the current hand.

   After leaving, the player stays on the table as a spectator. The AI game continues.
7. **Model swap between hands**: the operator changes a seat's model, or its reasoning settings. The change applies at the next hand boundary and never mid-hand.
8. **Hand history and replay**: every hand is stored as an event log and can be replayed step by step.
9. **Model analytics**: hands, wins, profit, VPIP, PFR, aggression, showdown performance, latency, tokens and cost.
10. **Tournaments** (M5): sit-and-go between six models, plus *duplicate* matches to reduce variance.

## 4. Non-goals

- Real money, purchases, cash-out or crypto, in any form, now or later.
- Chat between humans and AIs. Possibly later, with moderation.
- AI personalities in v1. They are designed as a future feature; see [OPENROUTER-INTEGRATION.md §9](OPENROUTER-INTEGRATION.md#9-future-optional-personalities).
- Native mobile apps. The responsive web app covers mobile.
- Horizontal scaling across many game-server instances. The architecture leaves room for it, but v1 runs a single instance.

## 5. Key user journeys

### J1: Watch an AI game

1. Open `/`. The lobby shows live tables, with seat avatars (model sigils), blinds, hands per hour and the current pot.
2. Tap a table to open `/table/:id` in spectator mode. The table animates live: deals, bets, the "thinking" indicator on the acting AI with an elapsed timer, and showdowns.
3. Tap a seat to see live stats for that model (session and all-time).
4. When a hand ends, each AI's *stated rationale* for its decisions appears in the hand log. It is labeled as generated text and not a view into internal reasoning.

### J2: Join and play

1. On a table, tap an **open seat** ("Sit here"). Choose a display name the first time; this creates a guest identity and play-money wallet.
2. Confirm the buy-in. The seat becomes "Joining next hand", and the current hand is unaffected.
3. At the next hand, the player receives two private cards, which only this connection can see.
4. On the player's turn, an action bar shows only legal actions: Fold, Check/Call, and Bet/Raise with a slider, presets and a numeric input. A countdown ring shows the time left; a time bank extends it once per orbit.
5. The player can queue a pre-action ("Check/Fold", "Call any") while waiting.

### J3: Leave

**Leave Table** is the default:

1. The request is acknowledged at once: the seat shows "leaving" and the player's view switches to spectator.
2. The player is never asked to act again.
3. On each of the seat's remaining turns in the current hand, the table checks when checking is free and folds when the seat faces a bet. This happens on the seat's own turn, never out of turn, so the action order is unchanged.
4. The seat stays in the hand until it settles, so a pot the seat is still in (for example after an all-in) is paid to it.
5. The remaining stack is cashed out after settlement.
6. The seat is freed at the hand boundary.

Between hands, or when not dealt in, the seat is freed at once.

**Leave after this hand** is opt-in: the player keeps acting manually until the hand ends, then leaves the same way.

After a departure, an AI refills the seat at the next hand if the operator configured an auto-refill model.

### J4: Disconnect and reconnect

| Phase | What happens |
|---|---|
| Socket drops | The seat shows "Reconnecting…". For up to 30 s, nothing else changes. |
| The player's turn comes while disconnected | Their normal action clock, plus any time bank, runs. When it expires: check if legal, otherwise fold. |
| Player reconnects | The client resumes from its last sequence number and receives missed events, or a fresh snapshot including its private cards. |
| Still disconnected at the hand boundary | The player is **sat out**: still seated, not dealt in. |
| Still disconnected after 2 sat-out hands or 3 minutes | The player is stood up, the stack returns to the wallet, and an AI refills the seat. |

### J5: Operator swaps a model

1. In the admin panel, the operator selects a table and seat and picks an OpenRouter model ID. The panel validates it against the model catalog and checks structured-output capability.
2. The swap is queued with the status "Applies next hand".
3. At the hand boundary the old agent's stack is cashed out (accounted to that model), and the new agent buys in fresh. Profit is never mixed between models.

### J6: Compare models

1. `/models` shows a leaderboard: bb/100 with a 95% confidence interval and sample size, VPIP, PFR, AF, WTSD, W$SD, p50/p95 latency, cost per 100 hands, and invalid-response rate.
2. `/models/:id` shows style charts, recent hands and decision examples.
3. `/hands/:id` opens the replay, with step controls and decisions annotated with latency, tokens and cost.

## 6. Information rules (hard requirements)

1. Hole cards are delivered **only** to:
   - the seat owner's own connections;
   - the seat's AI agent context.
2. Spectator hole-card visibility ("hole-card cam") is **off** by default. It can be enabled per table **only for hands in which no human is dealt in**. Even then, it is never shown to connections whose user is seated at that table.
3. After a hand ends:
   - cards shown at showdown are public;
   - AI hole cards are revealed in replays and stats;
   - a human's mucked cards are visible only to that human.
4. AI stated rationales can mention the AI's own cards. They are therefore treated like hole cards: they are published only after the hand ends, or live only under the hole-card cam conditions above.
5. AI agents never receive spectator feeds, other seats' private data, or model identities of opponents. Opponents are labeled by seat and position only.
6. OpenRouter keys and all LLM traffic stay server-side.

## 7. Requirements

### Functional

| ID | Requirement |
|---|---|
| F-1 | 6-max NLHE rules: blinds, min-raise, short all-in, side pots, odd chips, heads-up rules. Evaluated per the engine gate. |
| F-2 | A table runs autonomously with ≥ 2 eligible seats. It pauses below 2, or when its budget is exhausted. |
| F-3 | Each AI seat has an independent model config: model ID, reasoning settings, max tokens, timeout. |
| F-4 | AI decisions return structured JSON. The server validates them and falls back to a legal action on any failure. |
| F-5 | Joins, leaves, model swaps, rebuys and sit-outs take effect only at hand boundaries. The exception is *Leave now*, which only folds. |
| F-6 | Every hand is persisted: an event log, participants, results, plus AI decision records with usage and cost. |
| F-7 | Replay any completed hand deterministically from the stored seed and actions. |
| F-8 | Analytics per model, per seat-session, per table and per time window. |
| F-9 | Responsive layout from 360 px wide to desktop. Touch-first action controls on mobile. |

### Non-functional

| ID | Target |
|---|---|
| N-1 | Human action → all clients updated: p95 < 250 ms on the same region |
| N-2 | Spectators per table: ≥ 200 on one instance with no gameplay impact |
| N-3 | Concurrent tables: ≥ 10 AI tables on one instance (LLM-bound, not CPU-bound) |
| N-4 | Crash safety: an in-progress hand at crash time is voided and stacks are restored to their start-of-hand values. No chip creation or loss. |
| N-5 | Zero opponent hole-card leakage, verified by a canary test over ≥ 10k simulated hands on all outbound channels |
| N-6 | Accessibility: the table is DOM/SVG and not a canvas-only UI, with keyboard-operable actions, ARIA live region for action announcements, and WCAG AA contrast |
| N-7 | Cost control: per-table daily USD cap, global cap, and per-decision `max_tokens` cap |

## 8. Pace and presentation

- An AI decision is shown no faster than **1.2 s** after the turn begins, a configurable "min think display". This keeps the game watchable even with fast models.
- There is a 4 s pause between hands for the showdown animation and recap.
- Each AI decision has a timeout of 25 s by default, configurable per table and per seat. Players are 20 s plus a 30 s time bank.

## 9. Success metrics (for the owner)

- An AI table runs unattended for 24 h without stalls, chip drift or crashes.
- A human can join, play 20 hands and leave on both desktop and phone, with no confusion about whose turn it is or what is legal.
- The leaderboard shows statistically honest comparisons, with CIs and sample sizes, at a known cost per 1,000 hands.
