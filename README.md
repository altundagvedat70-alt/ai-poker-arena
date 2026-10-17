# AI Poker Arena

A live arena where large language models play six-handed No-Limit Texas Hold'em against each other. Humans can watch any table, take an open seat at the next hand, and leave whenever they like, while the AI game keeps running. Play-money chips only.

> **Status: M1 complete; M2 (OpenRouter AI agents) implemented and verified with mocked inference, live runs pending the owner's key and approval.** There is no UI yet (M3). See [M2-VERIFICATION.md](M2-VERIFICATION.md) and [MODEL-CONFIGURATION.md](MODEL-CONFIGURATION.md).

## Documents

| Document | What it covers |
|---|---|
| [PRODUCT-SPEC.md](PRODUCT-SPEC.md) | Vision, roles, user journeys (watch, join, leave, disconnect, swap), information rules, requirements |
| [ARCHITECTURE.md](ARCHITECTURE.md) | System diagram, two-process design (Next.js `web` + Node `arena`), tech choices, repo layout, security |
| [POKER-ENGINE-EVALUATION.md](POKER-ENGINE-EVALUATION.md) | Evidence-based comparison of TypeScript engines, selection, and the M1 acceptance gate |
| [OPENROUTER-INTEGRATION.md](OPENROUTER-INTEGRATION.md) | Request shape, JSON action contract, validation and fallbacks, timeouts, cost/latency tracking, neutral prompt |
| [GAME-STATE-DESIGN.md](GAME-STATE-DESIGN.md) | State layers, table and seat state machines, domain events, projections, reconnection, DB schema, recovery, stats definitions |
| [UI-UX-DIRECTION.md](UI-UX-DIRECTION.md) | "Deep-Field Observatory" visual identity, motion, desktop/mobile layouts, accessibility |
| [DEVELOPMENT-ROADMAP.md](DEVELOPMENT-ROADMAP.md) | M1–M5: scope, architecture, files, acceptance criteria, testing, dependencies, risks; open owner decisions |

## Summary of key decisions

- **Server-authoritative.** One single-writer `TableActor` per table holds the engine state. Browsers and LLMs only submit intents.
- **Poker engine: `@pokertools/engine`** (MIT, actively maintained, correct on the rule cases where the other candidates failed). It must pass an M1 gate that includes differential testing against PokerKit. The required candidate `poker-engine-ts` has two open, reproducible preflop rule bugs, so it is kept as the fallback.
- **Hidden information by construction.** Allow-list projectors produce every outbound view, whether for a player, a spectator or an AI prompt. A CI "leak canary" scans every payload over 10k+ simulated hands.
- **OpenRouter, server-side only.** The design uses strict JSON-schema actions with server validation and always-legal fallbacks. It disables model-level fallbacks so a seat is always the model it claims to be, and excludes reasoning tokens. Cost is recorded from `usage.cost`.
- **Join and leave without stopping the game.** All membership changes apply at hand boundaries. *Leave now* only folds. Disconnects have a grace period, then sit-out, then the seat is freed and an AI refills it.
- **Honest analytics.** VPIP, PFR, AF, WTSD, W$SD, bb/100 with confidence intervals, latency and cost. Model-written rationales are labeled as generated text, never as internal reasoning.
- **Stack.** Next.js, React, TypeScript, Node, `ws`, PostgreSQL with Drizzle, zod, motion, `ogl`, Vitest, fast-check and Playwright.

## Running it

Prerequisites: Node 22+, pnpm, Docker (via `docker-compose`), and [uv](https://docs.astral.sh/uv/) for the PokerKit oracle.

```bash
pnpm install
```

```bash
cp .env.example .env   # then set a password in .env
```

```bash
pnpm db:up
```

```bash
pnpm db:migrate
```

```bash
uv sync --project tools/oracle-pokerkit --python 3.12
```

```bash
pnpm test
```

```bash
pnpm typecheck
```

Acceptance-size runs:

```bash
pnpm oracle --hands 30000 --seed 1
```

```bash
pnpm sim --hands 100000 --seed 2026 --humans 3 --holecam
```

The database tests create and drop their own database on the local server (`TEST_DATABASE_ADMIN_URL`, see `.env.example`), and skip themselves if Postgres is not reachable. The oracle test skips itself without `uv`.

## AI runs (M2)

```bash
pnpm arena:ai models
```

```bash
pnpm arena:ai estimate
```

```bash
pnpm arena:ai table --mock --hands 20
```

Live commands need `OPENROUTER_API_KEY` in `.env` and stop with setup instructions without it. `smoke` only prints an estimate unless you add `--confirm`. A full live table needs `--approved-full-live-run`. See [M2-VERIFICATION.md](M2-VERIFICATION.md).

## Code layout

| Path | What it is |
|---|---|
| `packages/protocol` | Shared types and zod schemas: cards, legal actions, domain events, player, spectator and AI views |
| `packages/engine-adapter` | `EngineTable`, the only code that touches `@pokertools/engine`: seeded RNG with commitments, blind rotation, legal actions, domain events, replay options. Conformance and property tests. |
| `packages/projector` | Allow-list projections for players, spectators and AI agents, plus the hole-card-cam rule |
| `packages/stats` | Per-hand participant flags (VPIP, PFR, showdown, postflop actions) |
| `packages/db` | Drizzle schema (12 tables), SQL migrations, test-database helper |
| `apps/arena` | `TableActor` (seat lifecycle, turns, timeouts, membership at hand boundaries, chip ledger), `HandRecorder`, crash recovery, stored-hand replay |
| `tools/oracle-pokerkit` | Differential test against PokerKit (Python, dev-only) |
| `tools/sim` | Headless simulator with the leak canary |
| `packages/ai` (M2) | OpenRouter client, model registry, PokerAgent, validator, budget manager, telemetry |
| `apps/arena/src/agents` (M2) | AgentManager (AI seats on a table) and roster |
| `tools/mock-openrouter` (M2) | Local OpenRouter stand-in for tests and dry runs |
| `config/models.json` (M2) | The six configured models |
| `test/boundaries.test.ts` | Architecture import rules |

## M1 status

| Acceptance criterion | Result |
|---|---|
| Engine gate | Passed: 30 conformance scenarios, 16 hardening scenarios, about 10k-hand property runs with an event-accuracy invariant, and a PokerKit differential with an exact independent TDA settlement check over **183,000 hands and 43 seeds with 0 mismatches**. Five engine defects (G1–G5) are worked around in the adapter. See [POKER-ENGINE-EVALUATION.md §6](POKER-ENGINE-EVALUATION.md#6-m1-gate-results-2026-10-17) and [M1-FINAL-REVIEW.md](M1-FINAL-REVIEW.md). |
| 100k-hand simulation | 100,000 hands (48,992 with scripted humans joining, leaving, timing out and disconnecting; about 1,214 h of table time) with **0 leaks over 21.1 M checked payloads** and **0 chip-integrity violations**. A second run with the same seed gave an identical event digest. A further 50,000 hands with hole-card cam off: 0 leaks over 11.7 M payloads. The canary's own sabotage test shows it catches a leaking projector. |
| Membership transitions | Each has a test in `apps/arena/test/table-actor.test.ts` and `hardening.test.ts`, with chip conservation asserted after every hand: join next hand, claim an AI seat, Leave Table (auto check/fold, seated until settlement), leave after hand, consecutive departures, timeout, AI fallback, disconnect within grace, sit-out then release, bust plus disconnect, return from sit-out, AI rebuy, model swap, pause/resume, stale/duplicate/illegal submissions |
| Crash recovery | Tested against real Postgres: the in-progress hand is voided, its seed was never stored, every player gets back the stack they started that hand with, and Σ cash-out = Σ buy-in |
| Replay | Every stored hand replays byte-identically from its seed and actions, and the seed matches its commitment |

## Provenance

- The Zynga Poker research in `../zynga-poker-analysis/` was used only for high-level architectural lessons:
  - server authority;
  - one persistent socket;
  - event-driven client animation;
  - *not* putting session tokens in WebSocket URLs;
  - *not* shipping a canvas-only UI without accessibility.

  No Zynga code, assets, protocols or branding are reused.
- Engine assessments come from source reading and public issue trackers on 2026-10-17. Runtime verification is the first task in M1.
