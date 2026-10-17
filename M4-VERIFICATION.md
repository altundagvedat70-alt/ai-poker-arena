# M4 Verification: Human Participation

Date: 2026-10-17. Branch `m4/human-play` (from M3.5 `39f93fa`), local only (nothing pushed).

**No OpenRouter spending.** Every test and demo used practice mode (simulated AI decisions). The spending record is unchanged at 277 requests and $0.083803. The 200-hand benchmark was not run.

## Results at a glance

| Area | Result |
|---|---|
| Typecheck | Clean (arena, packages, web) |
| Unit and integration | **217/217** (21 files), including multi-process Postgres tests |
| Browser (Chrome, production build) | **14/14**: 9 M3/M3.5 tests plus 5 M4 tests |
| Interactive demo | A human signed in, took seat 1 from GPT-6 Luna at a hand boundary, played 12 actions over 3 hands (raise, calls, checks) through the UI, then used Leave Table. The AI reclaimed the seat at the boundary (screenshots below). |

## 1. Session ownership (fixes the M3.5 shared-database issue)

**Design.**
- **Lease row:** a `table_leases` row per table key (`ARENA_TABLE_KEY`, default `deep-field-1`) holds the owner id, a **fencing epoch**, and an expiry. All times come from the database clock.
- **Acquire:** an atomic upsert that succeeds only if the lease is expired. Every acquisition increments the epoch.
- **Heartbeat:** extends the lease only while owner and epoch still match. If it fails, the server **halts its run immediately** ("ownership lost").
- **Fencing:** every recorder write (and recovery) runs inside a transaction that first takes `SELECT … FOR SHARE` on its own lease row with matching owner and epoch. A deposed server therefore cannot write.
- **Owner only:** a server becomes "owner", and accepts start requests, only **after** its recovery completes. Until then it is "acquiring". A standby server serves spectators and history but refuses to start games (409).
- **Scoped recovery:** recovery is limited to tables recorded under the owned key (`arena_tables.owner_key`), so one server can never void another server's hands. Rows from before M4 belong to the default key.
- **Frozen processes:** database connections use `idle_in_transaction_session_timeout=5s` and `lock_timeout=5s`. A frozen process cannot hold locks that stall failover.

**Two independent server processes on one database** (`apps/arena/test/ownership.test.ts`):

| Test | Result |
|---|---|
| Same key | B stands by (start refused). A is SIGKILLed mid-hand. B takes over at epoch 2, voids **exactly** A's orphaned hand, and plays a new run. |
| Different keys (the M3.5 bug) | C starts and recovers while A is mid-hand. C voids 0 hands, and A's hands keep completing. |
| Split brain | A is **frozen (SIGSTOP)** mid-hand. B takes over and voids A's hand. A is resumed (SIGCONT), detects the loss, halts ("ownership lost"), and **wrote no rows after the takeover**. |

Bugs found and fixed while testing:
1. The lease reported "owner" before recovery finished, so a run started in that window could lose its first hand to its own recovery.
2. A frozen owner's open transaction held locks that stalled the standby's takeover.
3. Node's WebSocket fires only `error`, never `close`, when a connection is refused, which stalled the client's reconnect loop. The M3.5 restart test had passed by timing luck.

## 2. Authentication design (local development)

- **Guest identity:** guest sign-in with a display name (2–24 letters, digits, spaces, `. _ ' -`). No passwords, no payments, play chips only. The arena creates a `users` row and a `player_sessions` row.
- **Token:** 32 random bytes, returned once to the web server and **stored only as a SHA-256 hash**.
- **Cookie:** `arena_session`, **HttpOnly, SameSite=Strict, Path=/**, plus Secure on HTTPS, with a 12 h Max-Age. Page scripts cannot read it (verified). The response body never contains the token.
- **Expiry and revocation:**
  - sessions expire after 12 h;
  - **Sign out** revokes the session server-side and closes its live connections at once (`session_ended`);
  - commands from an expired session close the connection.
- **WebSocket auth:** the browser never sends the cookie to the arena. For each connection it gets a **single-use, 60-second ticket** from `POST /api/ws-ticket` and sends it in the first frame.
- **Trust boundary:** the arena's identity routes (`/api/internal/*`) need the web server's token.
- **CSRF and origin protection:**
  - every state-changing web route requires the same origin and a custom header (`x-arena-operator: 1`);
  - cross-site requests are refused (403), even with the header;
  - the WebSocket origin allowlist is unchanged;
  - the strict cookie adds a further layer.
- **Browser bundle:** no key, token, database string or operator token (bundle scan test).

## 3–5. Seats, gameplay, leaving (existing TableActor rules preserved)

- **Take a Seat:**
  - **Dialog:** lists the AI-controlled seats.
  - **Timing:** the claim takes effect only at the next **hand boundary**, using the existing `pendingSwap`.
  - **Chips:** the human buys in for 10,000 play chips (the table's buy-in); the AI's stack is cashed out.
  - **Limits:** one human at a time. A second claim is refused, the same user cannot claim twice, and a pending claim can be cancelled.
  - **Table size:** always six seats.
- **Private cards:** only through the player's own `you` message, which is the seat projection (`projectForSeat`) sent to that user's authenticated sockets. Spectators get only public events, history serves only public events, and AI prompts are checked for every other seat's hidden cards (existing check).
- **Actions:** Fold, Check, Call, Bet, Raise and All-in. Sizes are street totals clamped to the legal range in the UI. The **server validates everything**: authenticated user, their own seat, the current turn id, and engine legality. A resent action (same `actionId`) is applied once. Messages are rate-limited by a token bucket: excess commands are refused, and only sustained abuse disconnects.
- **Turn timer:** 20 s by default (`ARENA_HUMAN_ACTION_MS`), with a countdown ring corrected for clock skew. On timeout the table checks or folds for the player (`human_timeout`).
- **Disconnect:** the seat and clock continue. Reconnecting with a new ticket restores the seat and private cards. After the grace period (30 s) the player is sat out at a boundary (existing M1 rule).
- **Leaving:**
  - **Leave Table (confirm):** immediate acknowledgement, then auto check/fold until the hand settles, as in the approved M1 semantics.
  - **Leave After This Hand:** the human plays the hand out.
  - **Sit Out Next Hand / I'm back:** a new opt-in that uses the existing sit-out mechanics.
  - The AI **reclaims the seat only after the human has fully exited**, at the boundary.

Tests (`apps/arena/test/human.test.ts`, real HTTP and WebSocket):
- **Identity:** tickets (invalid, single use), revocation, expiry.
- **Seat transitions:** AI→human at the boundary.
- **Privacy:** private cards never in any spectator message, and the player's private message holds only their own cards.
- **Claims and actions:** duplicate claims, the one-human limit, below-minimum and above-maximum amounts rejected with the turn kept open, stale turn id, impersonation by another signed-in user ("not seated"), and a resent action applied once.
- **Leaving and sitting out:** timer timeout, Leave Table (only check/fold, then the AI returns), Leave After This Hand, Sit Out Next Hand (not dealt) and I'm back.
- **Connection:** disconnect and reconnect (seat and cards restored; timeouts, then sit-out after the grace period).
- **Blinds and chips:** the button moves clockwise every hand, the human posts both blinds in turn, Σ net = 0 every hand, and the chip audit balances.
- **Persistence:** the human's hands are recorded server-side, history never shows their unshown cards, and session tokens are stored hashed.

Browser tests (`e2e/human.spec.ts`):
- cookie flags and cross-site refusal;
- **two contexts, player and anonymous spectator**: every hole card the player received privately was checked against every spectator frame of that hand until its showdown, with no leaks;
- leave, with the AI returning;
- reconnect after a dropped socket;
- sit out and I'm back;
- leave after this hand;
- phone layout with the thumb-zone action bar;
- live disabled.

## 6. Interface

- **Sign-in and seats:** the header gains a sign-in control ("Playing as …" / Sign out). Take a Seat opens the seat dialog.
- **Human seats:** bone-toned plates with a monogram; your own seat is marked **YOU** and shows "your turn" when acting.
- **Private cards:** shown face-up only in your browser and only for the hand on screen.
- **Action bar:** phosphor-accented, with Fold / Check / Call / Bet-Raise / All-in, a slider, an exact amount, ½-pot / ¾-pot / pot presets, and the countdown. Keyboard: F, C, R, Enter. On phones it is pinned to the thumb zone in two rows.
- **Seat panel:** status, the seat-link indicator ("Reconnecting… your turn clock keeps running"), Cancel, Sit out next hand / I'm back, Leave after this hand, and Leave table with confirmation.

Screenshots (`docs/screenshots/`):
- `m4-take-seat.png`
- `m4-desktop-my-turn.png`
- `m4-spectator-view.png` (the spectator sees the human's cards face down)
- `m4-mobile-my-turn.png`

## Local testing

```bash
pnpm install
pnpm arena:dev                       # http://127.0.0.1:3000 (arena on :4100)
```

1. Start AI Game → Practice.
2. Sign in to play (any display name).
3. Take a Seat, pick a model's seat, and play from the next hand.

To keep it free, add `ARENA_DISABLE_LIVE=1`. Optional settings:
- `ARENA_TABLE_KEY` (one owner per key);
- `ARENA_HUMAN_ACTION_MS`;
- `ARENA_DISCONNECT_GRACE_MS`;
- `ARENA_LEASE_TTL_MS`.

```bash
pnpm test        # 217 tests (Postgres tests need TEST_DATABASE_ADMIN_URL from .env)
pnpm test:e2e    # 14 browser tests in your Chrome, practice mode, live disabled
```

## Known limitations

- **Authentication** is local guest identity: anyone who can reach the page can create a guest. A real provider (OAuth or email) plugs into the same session model.
- **Pages and operator controls** are not behind an account. Operator controls are protected by the local per-launch token only.
- **One human per table**, as specified for M4. No wallets: each seat starts a fresh 10,000 play-chip buy-in, and a busted human's session ends (M1 rule).
- **Display lag:** the private action bar is driven by authoritative state and can appear up to ~2.5 s before the animated table catches up.
- **Lease timing:** `ARENA_LEASE_TTL_MS` (default 15 s) bounds failover time. Within a TTL, a frozen owner's in-memory table may act briefly after resuming, but it cannot write, and its spectators are disconnected when it halts.
- **Tickets** are held in memory, which suits a single arena process per key.
- **Safari:** the M4 browser tests run in Chrome; a manual Safari pass is advised.

## M5 readiness

Human participation, ownership and recovery are verified. M4 is complete pending your review. Nothing for M5 has been started.
