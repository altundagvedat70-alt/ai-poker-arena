# M2 Verification: OpenRouter AI Agents

Date: 2026-10-17.

- **Branch:** `m2/openrouter-agents`, from the approved M1 baseline `33843e3`. Local only; nothing pushed.
- **Commit:** see `git log` on the branch.

**Status:** implemented and verified with mocked inference. **No live request has been made:** `OPENROUTER_API_KEY` is not configured, so the live smoke test stopped before any network call, as the brief requires (see §6). The full 100-hand live run needs your approval and is gated in code.

## 1. What was built

| Component | Where | Role |
|---|---|---|
| `OpenRouterClient` | `packages/ai/src/client.ts` | One chat-completions request with a hard deadline (AbortSignal); classifies errors; honours Retry-After; the key is held in a private field, never in errors, JSON or `inspect` |
| `ModelRegistry` | `packages/ai/src/registry.ts`, `config/models.json` | Six exact model IDs with pricing; exact lookups only; catalog check that reports problems and never edits the configuration |
| `PokerAgent` | `packages/ai/src/agent.ts` | One seat's model. Stateless per decision; one 30 s deadline; budget reservation per attempt; one transient retry and one repair; always returns a legal action; never throws |
| `AgentManager` | `apps/arena/src/agents/AgentManager.ts` | Runs a table's AI seats: snapshots `projectForAgent` at turn start, decides asynchronously, submits through `TableActor.submitAction` (validated), drops stale answers, pauses the table on a fatal provider error or an exhausted budget |
| `DecisionValidator` | `packages/ai/src/validator.ts` | Extracts JSON, applies the strict schema, makes naming-only normalisations, checks legality, clamps out-of-range amounts ("corrected"), and provides the check-or-fold fallback |
| `BudgetManager` | `packages/ai/src/budget.ts` | Conservative pre-request reservations; per-decision cap across all attempts; settlement from reported cost; exact integer nano-dollar ledger persisted in `.arena/budget-ledger.json`; overrun tracking |
| `AgentTelemetry` | `packages/ai/src/telemetry.ts` | Per-decision records (latency, tokens, reasoning tokens, reserved, reported and estimated cost, error class, source, served model and provider, rated) and per-model aggregates |
| Persistence | `HandRecorder.aiDecision`, migration `0001` | Every decision goes to `ai_decisions`, queued behind its hand row. The prompt is not stored, only its hash. |
| Mock OpenRouter | `tools/mock-openrouter` | Local HTTP stand-in: plays legal poker from the prompt, or misbehaves on script; records every request |
| CLI | `pnpm arena:ai …` | `models`, `estimate`, `smoke [--confirm]`, `table --mock`, `table --live --approved-full-live-run [--record]` |

The models and their selection rationale are in [MODEL-CONFIGURATION.md](MODEL-CONFIGURATION.md).

| Family | Model |
|---|---|
| OpenAI | `openai/gpt-6-luna` |
| Anthropic | `anthropic/claude-haiku-5.5` |
| Google | `google/gemini-3.1-flash-lite` |
| DeepSeek | `deepseek/deepseek-v4-flash` |
| Qwen | `qwen/qwen3.8-flash` |
| Meta | `meta-llama/llama-4-maverick` |

`pnpm arena:ai models` confirmed against the live catalog that all six exist, none is deprecated, and none costs more than configured.

## 2. Requirements checklist

| Requirement | How it is met | Evidence |
|---|---|---|
| Independent model ID per agent | One `PokerAgent` per configured model; `buildRoster` checks the occupant's model ID | integration test: each request's `model` matches its seat |
| Only its own private cards | Prompt built from `projectForAgent` (allow-list projector) | integration test over 30 hands: no other seat's hole card appears anywhere in any prompt |
| Public community cards and betting history | `Board:` and `Action this hand:` lines from public events only | prompt snapshot test |
| Legal actions | `LEGAL:` line from the engine's legal set | prompt snapshot test |
| Structured action JSON | Strict `json_schema` + `require_parameters` + response-healing + local strict zod schema | agent and validator tests |
| No access to other agents' state | Stateless requests: system prompt + own view (+ own repair turn only); no shared history; opponents anonymised (no names, labels or model IDs) | integration test: no assistant turns from others, no other model ID or label in any prompt |
| Engine authoritative; agents never mutate state | Decisions go through `TableActor.submitAction`, which re-validates with the engine; the AI package cannot import the engine, adapter, DB or projector | boundary test; actor rejects illegal and stale submissions |
| Identical neutral instructions, no personalities | `neutral-v1` system prompt for every model; personalities left for later (plan §9) | snapshot test |
| Strict output validation | zod `.strict()` schema; 45 validator cases | `validator.test.ts` |
| Legal-action validation | `resolveAction` against the legal set, then the actor/engine again | validator and agent tests |
| Retry policy for transient failures | 429 (Retry-After), 502, 503, network, 5xx: retried once if ≥ 40% of the deadline remains and the decision's cap allows | agent tests |
| Configurable timeouts | Per-decision deadline (`timeoutMs`, 30 s by default); actor backstop at +2 s | timeout tests |
| Automatic legal fallbacks | Check if free, otherwise fold, on every failure path; source `fallback_timeout`, `fallback_invalid`, `fallback_error` or `fallback_budget` | agent and integration tests |
| Error, latency, token and cost tracking | `DecisionRecord` + `statsByModel()` + `ai_decisions` columns | DB test |
| A failed model call never freezes a table | `decide` never throws and always resolves within its deadline; the actor's turn timer is the backstop; fatal errors pause the table after the hand completes on fallbacks | "pause on 402", "timeout" and "mixed failures" integration tests |

## 3. Budget controls

| Limit (from the brief) | Enforcement |
|---|---|
| $5 initial run budget | Persistent ledger `.arena/budget-ledger.json` (gitignored), created for $5. A different total is refused unless you start a new ledger. |
| ≤ $0.02 estimated per decision | The sum of reservations across a decision's attempts may not exceed $0.02. A retry that would exceed it is not sent; the decision falls back. |
| No request the budget cannot cover | `reserve()` is called before every request and refused if (spent + open reservations + this estimate) > total |
| 30 s decision timeout | The whole decision, retries included |
| ≤ 100 hands initially | `table --hands` is limited to 1–100; live runs also need `--approved-full-live-run` |

**Reservation** = conservative prompt tokens (characters/3 plus overhead) × the highest applicable prompt price, plus `max_tokens` × the highest completion or reasoning price, plus the per-request fee.

**Settlement**, in order of preference:

1. OpenRouter's reported `usage.cost`;
2. an estimate from the reported tokens;
3. the full reservation (for example after a timeout, which may still be billed).

Reconciliation is tracked in the ledger and telemetry: reported versus estimated versus reserved, plus any overrun (actual above reservation).

> **Limitation.** Application-side budgeting bounds what this application spends *by its own accounting*. It cannot guarantee an exact provider billing ceiling:
>
> - provider charges can differ from `usage.cost`;
> - an aborted request can still be billed;
> - other users of the same key are invisible here.
>
> For a hard cap, give the OpenRouter key its own credit limit (for example $5).

**Estimates** (`pnpm arena:ai estimate`, prompt sizes assumed conservatively at ~844 tokens):

| Model | Reservation per request | Worst case per decision (cap $0.02) | Typical per decision |
|---|---|---|---|
| openai/gpt-6-luna | $0.00213 | $0.00640 | $0.00023 |
| anthropic/claude-haiku-5.5 | $0.00213 | $0.00640 | $0.00023 |
| google/gemini-3.1-flash-lite | $0.00636 | $0.01907 | $0.00066 |
| deepseek/deepseek-v4-flash | $0.00082 | $0.00247 | $0.00013 |
| qwen/qwen3.8-flash | $0.00205 | $0.00616 | $0.00027 |
| meta-llama/llama-4-maverick | $0.00083 | $0.00248 | $0.00035 |

- **Smoke test** (one decision per model): typical ≈ **$0.002**, worst case ≤ **$0.043**.
- **Full run** (100 hands, about 1,000 decisions): typical ≈ **$0.31**. The worst case is bounded by the $5 budget, which pauses the table.

The "typical" figures assume about 300 completion tokens. Models reasoning at high default effort (DeepSeek) can use more; the smoke test will measure it.

## 4. Test results (mocked inference)

`pnpm test`: **180 / 180 pass**, and `pnpm typecheck` is clean. M2 added 81 tests; all 99 M1 tests still pass unchanged.

| Suite | Tests | Covers |
|---|---|---|
| `packages/ai/test/validator.test.ts` | 45 | JSON extraction, strict schema, normalisations, legality, clamping, fallbacks |
| `packages/ai/test/agent.test.ts` | 18 | Request shape (model, schema, provider filter, excluded reasoning, no model fallbacks); fenced, invalid (+repair), illegal (+repair→fallback), out-of-range (corrected); timeout (fallback inside the deadline); 429/502 retry; 503 give-up; 402/403/401 fatal; error inside a 200; truncation; model mismatch (unrated); missing cost (estimated); budget refusal (no request sent); garbage never throws; key never exposed; prompt snapshot |
| `packages/ai/test/budget.test.ts` | 10 | Per-decision cap across attempts, insufficient budget, settlement order, exact totals, overrun, persistence, long-context overrides, every model fits the cap |
| `apps/arena/test/agents.test.ts` | 6 | Six agents on a live TableActor over HTTP (real time): **100 complete hands**, legal actions only, chips conserved; **isolation** over 30 hands; **timeout recovery**; **budget enforcement** (pauses, never overspends, no overrun); **402 pause without freezing**; **every failure mode mixed** across 25 hands |
| `apps/arena/test/recording.test.ts` (+1) | 1 new | Every decision persisted to `ai_decisions` with usage, cost and source; no prompt text stored |
| `test/boundaries.test.ts` (+1) | 1 new | `packages/ai` cannot import the engine, adapter, DB, projector or arena app |

### Verification items requested in the brief

| Item | Result |
|---|---|
| Legal action enforcement | ✅ 100 hands: every decision applied by the actor; no rejected submission. Validator and actor checks are separate layers. |
| Private-information isolation | ✅ No other seat's hole card in any prompt (every request over 30 hands, more than 100 requests checked); no opponent identity |
| Timeout recovery | ✅ A model slower than its deadline gets `fallback_timeout` in < 1 s with a 300 ms deadline; the table keeps playing |
| Budget enforcement | ✅ Spending ≤ total; overrun 0; refusals trigger `fallback_budget` and pause the table; a refused request is never sent |
| Agent independence | ✅ Separate agent per model; each request carries only its own seat; no shared or foreign history |
| Chip conservation | ✅ Nets sum to zero per hand; ledger balanced after 100 AI hands and after the mixed-failure run |
| Hand completion | ✅ 100 / 100 hands completed with mocks; all hands completed under mixed failures, timeouts and a 402 |

### Defects found and fixed during M2

| Defect | Fix |
|---|---|
| Budget totals drifted with floating-point sums (spend reached $0.0600000000000003 against a $0.06 cap) | Integer nano-dollar ledger, rounded up |
| A long-context price override (applies only above 100k prompt tokens) inflated Claude Haiku's reservation 5× | Overrides with a size condition apply only when it can hold |
| The $0.02 cap applied per request, so a 3-attempt decision could reach $0.03 | The cap now covers a decision's attempts together |
| The CLI paused the table from inside a listener; the actor's reentrancy guard caught it | Deferred with `queueMicrotask` |

## 5. Constraints preserved

- All M1 rules and decisions D1–D4 are unchanged. Only one table setting changed: the AI decision timeout default went from 25 s to 30 s, per the brief.
- A model's "fold" when checking is free becomes "check" (M1 finding G4).
- No-decision turns are still auto-checked, so no model is called for them.
- The key is read from the environment or `.env` and never printed, logged, stored or committed. `.env` and `.arena/` are gitignored.
- No other project was modified, and nothing was pushed.

## 6. Live smoke test: not run (key missing)

`pnpm arena:ai smoke --confirm` stopped before any request:

> OPENROUTER_API_KEY is not set, so no live request was made.

Setup:

1. Create a key at https://openrouter.ai/settings/keys. Recommended: set the key's credit limit to $5 as a provider-side hard cap.
2. Add `OPENROUTER_API_KEY=<key>` to `ai-poker-arena/.env` on its own line. The file is gitignored; don't paste the key into chat.
3. Run `pnpm arena:ai smoke` to see the estimate (no request), then `pnpm arena:ai smoke --confirm` to make one live decision per model (typical ≈ $0.002, worst case ≤ $0.043).

The full live run, `pnpm arena:ai table --live --hands 100 --approved-full-live-run --record`, refuses to start without that flag. It will not be run without your approval.

## 7. Remaining risks

| Risk | Note |
|---|---|
| `data_collection: "deny"` may exclude some providers | It could cause 503 "no provider meets routing requirements" for a model. The smoke test will show this; switching to "allow" is your decision (plan D6). |
| Default reasoning effort differs by family | Comparisons are "as served by default" (plan D5). Pinning effort per model is a configuration change and a new cohort. |
| Reasoning models at high default effort can be slow | A 30 s timeout means a fallback, which telemetry records. The smoke test will measure real latency. |
| Typical-cost estimates assume about 300 completion tokens | They are replaced by measured figures after the smoke test. |
| The catalog changes (prices, deprecations) | Run `pnpm arena:ai models` before each live run; it reports and never auto-substitutes. |

## 8. Approval requested

1. Add the key to `.env` (step 6). Then approve the **live smoke test** (6 decisions, about $0.002 typical, at most $0.043), or tell me you've added the key and I'll run it and report the results.
2. After reviewing the smoke results, approve the **full 100-hand live run** (about $0.31 typical, hard-stopped by the $5 application budget).
