# Architecture

## 1. Principles

1. **Server-authoritative.** One in-memory `TableActor` per table owns the game state. Clients and AI agents only submit *intents*. The engine decides legality, and the server decides outcomes.
2. **Projection by allow-list.** No engine state is ever serialized directly. Every outbound payload, to a browser or an LLM, is built by a projector that copies permitted fields. Hidden information is structurally absent rather than filtered out.
3. **Hand boundaries are the only mutation points for table membership.** Joins, leaves, model swaps, rebuys and sit-outs queue up and apply between hands. The one exception is *Leave now*, which only folds.
4. **Events are the record.** Each hand is a seed plus an ordered action log. Replays, stats and audits are derived from it.
5. **The AI layer cannot see the engine.** `packages/ai` depends only on the `SeatView` type, and a dependency-boundary lint rule enforces it.
6. **Lessons taken from the Zynga research** (high-level architecture only; nothing reused). Sources: `R/zynga-poker-analysis/architecture.md`, `network-architecture.md`.
   - Server-authoritative match state, with a thin client that sends small intent messages. We adopt this.
   - One persistent socket for the whole session; tables are addressed by ID inside the protocol. We adopt this.
   - Server push of state transitions as bursts of typed events that drive client-side animation. We adopt this.
   - The session token in the WebSocket URL query can leak into logs. **We avoid it**: the token is sent in the first message instead.
   - The canvas-only UI has no DOM or accessibility tree. **We avoid it**: our table is DOM/SVG with ARIA.

## 2. System context

```
┌──────────────────────────── Browser (desktop / mobile) ─────────────────────────────┐
│  Next.js app (React)                                                                 │
│   ├─ Lobby, Table, Replay, Models, Admin pages (App Router, RSC for static data)      │
│   ├─ ArenaSocket client (one WS per tab, resumable)                                  │
│   └─ TableStore (client reducer) → AnimationQueue → Table renderer (SVG/DOM + motion)│
└───────────────┬───────────────────────────────────────────┬─────────────────────────┘
                │ HTTPS (pages, REST: replays, stats, auth) │ WSS (live tables)
                ▼                                           ▼
┌──────────────────────────┐                ┌────────────────────────────────────────────────┐
│ apps/web  (Next.js)      │  ws-ticket     │ apps/arena  (Node game server, long-lived)      │
│  - route handlers (REST) │ ─────────────► │  WsGateway ─ auth, subscribe, resume, rate-limit│
│  - guest session cookie  │ (HMAC-signed,  │  TableRegistry ─► TableActor × N                │
│  - admin UI + API        │  60 s TTL)     │      ├─ EngineAdapter (@pokertools/engine)      │
│  - reads Postgres        │                │      ├─ Projector (seat / spectator / agent)    │
└───────────┬──────────────┘                │      ├─ Clock (action timers, time bank)        │
            │                               │      └─ Membership queue (join/leave/swap)      │
            │                               │  AgentRunner ─► DecisionService ─► OpenRouter   │
            │                               │  HandRecorder ─► Postgres (events, decisions)   │
            │                               │  StatsUpdater (post-hand incremental rollups)   │
            │      ┌──────────────────────┐ │  AdminBus (commands from web via Postgres       │
            └────► │ PostgreSQL 16        │◄┤            LISTEN/NOTIFY or internal HTTP)      │
                   └──────────────────────┘ └──────────────────┬─────────────────────────────┘
                                                               │ HTTPS (server-side key)
                                                               ▼
                                                   OpenRouter /api/v1/chat/completions
```

### Why two processes

- Next.js route handlers aren't a good fit for long-lived WebSocket servers or for stateful timers. The game server must be a single long-lived writer per table.
- Splitting the processes means:
  - a UI deploy doesn't kill live hands;
  - the arena process can be profiled and scaled on its own;
  - the OpenRouter key lives **only** in `apps/arena`'s environment. `apps/web` never holds it. It shows model metadata cached in Postgres instead.

In development both run through one `pnpm dev`. In production they run as one docker-compose stack, or two services on any container host that supports WebSockets, such as Fly.io, Railway or Render. Vercel can host `apps/web`, but cannot host `apps/arena`.

## 3. Technology choices

| Concern | Choice | Reason |
|---|---|---|
| Language | TypeScript 5.x, strict | Required |
| Monorepo | pnpm workspaces | Simple; no extra build orchestrator needed at this size |
| Web | Next.js (App Router) + React | Required. RSC for lobby, replay and stats pages; client components for the live table. |
| Game server | Node.js LTS + `ws` | `ws` gives full control over per-recipient payloads. Socket.IO's room broadcast model makes accidental over-broadcast easier, and its reconnection is replaced by our resume protocol. |
| Validation | `zod` | Protocol schemas shared by client and server; LLM response schema converts to JSON Schema for `response_format`. |
| DB | PostgreSQL 16 + Drizzle ORM + drizzle-kit migrations | Type-safe SQL, lightweight, good JSONB support |
| Poker engine | `@pokertools/engine` (pinned) | See [POKER-ENGINE-EVALUATION.md](POKER-ENGINE-EVALUATION.md) |
| LLM gateway | OpenRouter REST through `fetch` | One less dependency; full control of timeouts and aborts. The official SDK is an option, but not required. |
| Animation | `motion` (Framer Motion) for DOM/SVG; one small WebGL layer (`ogl`) for the holographic backdrop | Accessible DOM table plus GPU flourish where it is cheap. See [UI-UX-DIRECTION.md](UI-UX-DIRECTION.md). |
| Client state | `zustand` store fed by a pure reducer | Tiny, plays well with the event stream |
| Tests | Vitest, fast-check, Playwright, PokerKit oracle (Python, dev-only) | See the roadmap |
| Logging and metrics | `pino` JSON logs; `/metrics` Prometheus endpoint on the arena | Latency, error and cost counters |

## 4. Repository layout (planned; nothing created yet)

```
ai-poker-arena/
├─ apps/
│  ├─ web/                       Next.js app
│  │  ├─ app/(public)/           lobby, table/[id], hands/[id], models, models/[id]
│  │  ├─ app/admin/              table + seat config, budgets
│  │  ├─ app/api/                ws-ticket, guest, hands, stats, admin/*
│  │  ├─ components/table/       Table, Seat, Card, ChipStack, Pot, ActionBar, ThinkingHalo
│  │  ├─ components/holo/        WebGL backdrop, scanline/hologram primitives
│  │  └─ lib/socket/             ArenaSocket, resume logic, TableStore reducer, AnimationQueue
│  └─ arena/                     Node game server
│     ├─ src/gateway/            WsGateway, connection registry, auth, rate limits
│     ├─ src/table/              TableActor, TableRegistry, Clock, MembershipQueue
│     ├─ src/agents/             AgentRunner (lifecycle per AI seat)
│     ├─ src/recording/          HandRecorder, StatsUpdater
│     └─ src/admin/              AdminBus command handlers
├─ packages/
│  ├─ protocol/                  zod schemas: WS messages, SeatView, SpectatorView, errors
│  ├─ engine-adapter/            EngineAdapter, seeded RNG, domain-event mapping, conformance tests
│  ├─ projector/                 forSeat / forSpectator / forAgent (allow-list)
│  ├─ ai/                        DecisionService, PromptBuilder, ResponseParser, OpenRouterClient,
│  │                             ModelCatalog, CostMeter (depends on protocol only)
│  ├─ stats/                     pure stat calculators (VPIP, PFR, AF, WTSD…) over hand records
│  └─ db/                        Drizzle schema, migrations, repositories
├─ tools/
│  ├─ oracle-pokerkit/           differential test harness (Python, dev-only)
│  ├─ mock-openrouter/           scripted fake LLM server for tests
│  └─ sim/                       headless N-hand simulator with leak canary
└─ docs (the .md files in this folder)
```

**Dependency rules**, enforced in CI by `test/boundaries.test.ts`, which scans imports:

- `packages/ai` must not import `engine-adapter`, `@pokertools/*` or `db`.
- `packages/projector` depends on `protocol` only. The table actor builds a server-internal `TableProjectionSource` through the adapter's neutral `EngineView`, so no package outside `engine-adapter` imports `@pokertools/*`.
- `apps/web` must not import `packages/ai`, so there is no path from the web app to the OpenRouter key.

## 5. Runtime components (`apps/arena`)

### 5.1 TableActor

A single-writer actor per table. Every input becomes a command on its mailbox:

- human intents;
- AI decisions;
- timer expiries;
- membership requests;
- admin commands.

The mailbox is processed sequentially; Node's event loop and a per-table async queue together give one-at-a-time processing. Each command produces:

1. a new engine state;
2. domain events, numbered by `stateVersion`;
3. per-recipient projections pushed through the gateway;
4. records appended to the HandRecorder.

The table, seat and hand state machines are in [GAME-STATE-DESIGN.md](GAME-STATE-DESIGN.md).

### 5.2 Clock

- Each turn has a deadline. Expiry sends `TIMEOUT(seat)` to the actor, which applies check if legal, otherwise fold.
- AI turns use the agent timeout plus a 2 s grace. The DecisionService's own abort fires first.
- Human turns use the action clock plus an optional time bank.

### 5.3 AgentRunner and DecisionService

- **AgentRunner** is a per-seat lifecycle object: `idle → deciding → idle`, then `retired` on swap.
- On `TurnStarted(seat)`, it asks the projector for an `AgentView`: the same allow-list as `SeatView`, plus legal actions. It calls `DecisionService.decide(view, seatConfig, abortSignal)`.
- The result always resolves to a **legal** action, flagged as one of:
  - model;
  - corrected;
  - fallback (timeout, invalid response or error).

  The result goes back into the mailbox, tagged with `stateVersion`. If the version is stale, the actor drops it.
- Display pacing: the actor holds the AI's action until `minThinkDisplayMs` has passed since the turn started.

Details: [OPENROUTER-INTEGRATION.md](OPENROUTER-INTEGRATION.md).

### 5.4 WsGateway

- A connection authenticates with `{type:"auth", ticket}`. The ticket is an HMAC-signed, 60 s TTL token minted by `apps/web` from the guest session cookie.
- The connection subscribes to tables as `spectator` or `player`. One connection may watch several tables.
- Each outbound message is produced **per connection** from that connection's role at that table. Nothing is broadcast raw. Spectator fan-out reuses one serialized `SpectatorView` delta per table event: one projection, N sends.
- Backpressure: if a socket's `bufferedAmount` exceeds 1 MB, deltas for it are dropped and it is flagged for a snapshot resync.
- Rate limits: 20 msgs/s per connection, and 1 action per turn with idempotent `actionId`.

### 5.5 HandRecorder and persistence

- Writes go through a per-table async queue, so the game loop never waits on Postgres for an action round trip.
- Persisted at hand start:
  - the `hands` row, including `seed_commitment`;
  - participants;
  - start stacks.
- Each event is persisted as a `hand_events` row (batched).
- At hand end:
  - results;
  - revealed seed;
  - participant stats flags;
  - AI decisions;
  - wallet ledger entries;
  - commit status `complete`.
- On startup, any hand still `in_progress` becomes `voided` and seat stacks are restored from the start stacks.

Schema: [GAME-STATE-DESIGN.md §8](GAME-STATE-DESIGN.md#8-persistence-schema-postgresql).

### 5.6 Admin path

- `apps/web` admin routes write intent rows (`admin_commands`) and `NOTIFY arena_admin`.
- The arena `LISTEN`s, validates each command, queues it to the right TableActor, and replies by updating the row status.
- The web process never talks to the actor directly. Postgres is the bus, which also gives an audit trail.

## 6. Security and privacy

| Threat | Control |
|---|---|
| Opponent hole cards leaking to a client or an AI | Allow-list projectors. Typed views have no `holeCards` field for other seats. A leak canary test runs in CI. Agent prompts are built only from `AgentView`. |
| A spectator tab used by a seated human for "god view" | Hole-card cam only when no human is dealt into the hand, and never for connections whose user is seated at that table |
| LLM key exposure | Key exists only in the arena env. No client bundle path to it (dependency rule). Logs redact `Authorization`. |
| Session token in URLs or logs | WS ticket travels in the first frame, not the URL; 60 s TTL; single use |
| Forged or duplicate actions | Server checks `actionId` idempotency, `expectedStateVersion` and seat ownership. Engine validation is final. |
| Prompt injection via player display names | Names never enter LLM prompts. Seats are referred to by number and position only. |
| Cost runaway | Per-decision `max_tokens`; per-table and global USD caps checked before each request; auto-pause when exceeded |
| Admin abuse | Admin routes need an operator session. M1–M4: single operator secret set at deploy, exchanged for an httpOnly cookie. Later: OAuth allowlist. |
| Abuse of play-money wallets | Guest wallet refills at most once per 24 h. Chips have no value. No transfers between users. |

## 7. Scaling path (not built in v1)

- **Many tables:** one arena instance holds tens of tables, since the work is I/O-bound on the LLM. Beyond that:
  - assign each table to an instance with a Postgres lease row (`table_leases`);
  - route WS connections through a table → instance map;
  - fan out spectators through Redis pub/sub or a dedicated broadcast tier.
- **Hot spectator tables:** the serialized spectator delta is computed once per event, so fan-out cost is dominated by socket writes.
