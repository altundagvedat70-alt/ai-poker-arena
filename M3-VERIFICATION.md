# M3 Verification: Live Spectator Arena

Date: 2026-10-17. Branch `m3/spectator-arena`, local only (nothing pushed). No live OpenRouter session was started during M3.

## Run locally

```bash
pnpm install
pnpm arena:dev          # arena server :4100 + web :3000 (dev)
pnpm arena:dev --prod   # production build, then serve
```

Open http://127.0.0.1:3000.

- **Start AI Game → Practice** uses the real engine, TableActor and agents against a local mock of OpenRouter: no models are called and nothing is billed.
- **Live** needs a cost quote, the typed phrase `START LIVE SESSION`, and `OPENROUTER_API_KEY` in `.env`. It uses the existing budget, with a per-session cap of at most $5.
- **`ARENA_DISABLE_LIVE=1`** makes live runs impossible, even when a key is set.

Tests:

```bash
pnpm test        # 200 unit/integration tests
pnpm test:e2e    # 6 browser tests (installed Chrome; live disabled)
```

## Architecture (reuses M1/M2 unchanged)

- **`apps/arena/src/server`:**
  - `ArenaSession` wires TableActor, AgentManager, the roster, the budget, RunStatusReporter and InformationCheck exactly as the CLI does.
  - `SpectatorHub` sequences messages, keeps a replay ring buffer, fans out messages, and parses every outbound message with strict schemas.
  - `ArenaServer` serves `ws /live`, the public `GET /api/state`, and the operator routes `quote`, `start`, `pause`, `resume` and `stop`, which need a bearer token.
- **`packages/protocol/src/live.ts`:** the live protocol, shared by server and browser.
- **`apps/web` (Next.js 16):**
  - The spectator UI (Deep-Field Observatory design).
  - Server-side operator proxy routes. They hold a per-launch token and refuse cross-site requests.
  - The web app imports only `@arena/protocol` (boundary test).
  - The dev launcher gives the web process an allow-listed environment: no OpenRouter key, no database settings.
- **Transitions:** each engine transition's spectator view travels on its last event. Earlier events in the same transition animate from their own public data, so the page never shows a state ahead of the event being animated.

## Verification results

- **Unit and integration tests:** 200/200 pass, and both packages typecheck. New in M3:
  - server: no autostart, operator auth, every live-start guard, a streamed practice game checked against the actor's secrets on every message, resume and snapshot, pause/resume/stop, origin check;
  - client: socket ordering, gaps, duplicates and epochs; the reducer; the animation queue;
  - a web boundary test.
- **Browser (Chrome, production build):** 6/6 pass.
  1. Loading or watching starts nothing. Live cannot start without a quote, the exact phrase and a key. Cross-site and token-less control requests are refused.
  2. A practice game streams correctly:
     - hands 1–6, each exactly once and in order;
     - no hole cards in any WebSocket frame, and shown cards only after that hand's showdown;
     - the face-up cards in the DOM equal the server's view;
     - stacks and pot equal the server;
     - every played animation matches a received event, in order;
     - 6 hand results and 6 model profiles.
  3. Pause takes effect after the current hand (no deal while paused) and the DOM equals the server. Resume continues play. Stop takes effect after the current hand.
  4. A dropped socket reconnects and resumes with no sequence gaps or duplicate hands, and the display resynchronizes.
  5. Mobile (390×844): tall table, no horizontal scroll, all six seats on screen without overlap.
  6. Desktop: no overlapping seats. The client bundle contains no key, operator token or database strings.
- **Screenshots:** `docs/screenshots/m3-desktop*.png` and `m3-mobile*.png`, taken in practice mode, which is why latencies are ms and costs $0.

## Bugs found and fixed during M3

- Each event of a multi-event transition carried the end-of-transition view, so the display could show a state ahead of the animation. It was not a leak, because everything became public in the same atomic step.
- The log's auto-scroll dragged the whole page on mobile.
- The result banner was shown before the displayed hand had ended, and was keyed to the latest result instead of the displayed hand.
- The animation backlog lagged the live game at fast pace; added a time-based catch-up (≤ 2.5 s).

## Known gaps / risks

- Spectator sockets are unauthenticated (public, read-only). Ticket auth arrives with players in M4.
- Operator control is protected by a local per-launch token only; there are no user accounts.
- The backdrop uses a 2D canvas instead of the planned WebGL `ogl` layer. Animation uses WAAPI, not the `motion` library. Stated rationales are not displayed yet.
- No database recording from the server yet. Live runs from the UI have not been exercised (not started, by instruction).
- No Prometheus metrics yet.
