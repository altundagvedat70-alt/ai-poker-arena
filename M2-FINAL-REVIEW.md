# M2 Final Review: OpenRouter AI agents

Date: 2026-10-17. Branch `m2/openrouter-agents`, local only (no remote, nothing pushed).

## Verdict

M2 works end to end with real models. In a 20-hand live game, all six models played complete Texas Hold'em hands through the M1 engine and TableActor with these results:

- zero illegal actions reached the engine;
- chips balanced after every hand;
- no hidden card reached any model;
- OpenRouter's bill reconciled exactly with the application's accounting.

The one reliability defect found was Qwen timing out. It is fixed with a provider-verified reasoning budget.

Two acceptance criteria from the roadmap remain open: a ≥ 200-hand live run, and Prometheus metrics (see §5). Neither blocks M3; both can close in parallel.

No poker rule or approved M1 behaviour changed in M2 finalization.

## 1. Commits

| Commit | Content |
|---|---|
| `7d89636` | M2: OpenRouter agents, budget controls, mock-verified |
| `a24c657` | Smoke test session cap ($0.05) |
| `06e450d` | Live table safety: session cap, per-hand chip audit, prompt privacy check, run record |
| `6cce9ba` | Qwen reasoning budget (512, provider-verified) and live run status |
| *this report* | The commit that adds this file (hash given in the hand-off message) |

## 2. Final test results

### Automated

| Check | Result |
|---|---|
| `pnpm test` | **184 / 184 passing**, 16 files: engine adapter, oracle differential, simulation and canary, table actor, recording, agents, AI client and validator, budget, run status, architecture boundaries |
| `pnpm typecheck` | clean |
| Mock 20-hand game (`table --mock --hands 20 --max-usd 0.25`) | 20/20 hands, 497 decisions, 20/20 chip audits balanced, 0 leaks in 497 views and 497 prompts, 0 rejected actions |
| Live status during the mock game | An independent poller read the status file every 100 ms. It saw 28 snapshots, with completed hands moving through every value 0 to 20 and never going backwards. The state went `running` → `completed`. No snapshot contained a card token or any forbidden field. |
| Budget stop (mock, $0.01 cap) | The refused request fell back to a legal fold, the hand finished, and the table paused with chips balanced. |

### Live (OpenRouter)

| Run | Requests | Result | Billed |
|---|---|---|---|
| Smoke test: one decision per model | 6 | 6/6 valid model actions, first attempt | $0.000816 |
| 20-hand game, $0.25 session cap | 216 | See below | ≈ $0.0360 |
| Qwen reasoning probe | 8 | 8/8 valid, budget honoured | $0.0016 |
| **Total** | **230** | | **$0.038481** |

**Billing reconciliation.** OpenRouter's usage figure for the key (`GET /api/v1/key`) is $0.038481, which equals the application's sum of reported `usage.cost` ($0.038481). The 18 timed-out requests were therefore not billed.

The application's own ledger shows $0.073875. It deliberately counts each timed-out request at its full reservation, so it overstates rather than understates. The key has a provider-side credit limit of $4, which is the actual billing ceiling.

**20-hand game.**
- **Hands:** 20 completed, stopped at the hand limit.
- **Decisions:** 215 decisions, 216 prompts (one repair attempt).
- **Checks:** every chip audit balanced, and none of the 215 agent views or 216 outgoing prompts leaked a card.
- **Validation:** none of the 215 actions were rejected by the actor.
- **Latency:** 6.6 s on average, 4.5 s excluding timeouts.
- **Fallbacks:** 18, all of them timeouts: Qwen 17 and DeepSeek 1. One empty Llama reply was repaired on the second attempt.
- **Final stacks (net):** DeepSeek +3,100, Qwen +500, Gemini +100, Luna 0, Llama −125, Haiku −3,575.

Twenty hands support no conclusions about playing strength.

## 3. Qwen configuration recommendation

**Adopted: `reasoning.maxTokens: 512` for `qwen/qwen3.8-flash` only** (request: `reasoning: { exclude: true, max_tokens: 512 }`).

- **Cause.** Qwen reasons by default. At about 50 tokens/s, decisions over about 1,400 tokens passed the 30 s deadline: 17 of 34 in the live game.
- **Control.** The catalog reports `supports_max_tokens: true` and no effort levels for this model, so the budget (Alibaba `thinking_budget`) is the supported control. Both endpoints are Alibaba, and both list `reasoning`.
- **Provider verification.** At budget 128, reported reasoning tokens were exactly 128 on all 4 requests. At budget 512 they were 161, 512, 512 and 512. All 8 answers were valid. Latency was 3 to 12 s.
- **Unchanged.** The global 30 s timeout, the neutral prompt (`neutral-v1`) and the other five models' configurations.
- **Cohort.** Qwen decisions before and after this change are separate cohorts and must not be pooled.

Details are in [MODEL-CONFIGURATION.md](MODEL-CONFIGURATION.md#model-specific-change-qwen38-flash-reasoning-budget-2026-10-17).

**Follow-up.** The budget's effect on decision quality is unmeasured. Confirm the timeout rate in the next live run, which should be at or near zero. If quality looks impaired, try 768, which still allows about 15 s of output time.

## 4. Live run status (new)

`RunStatusReporter` writes `.arena/runs/<run>.status.json` atomically. It writes at most every 250 ms, and always at each hand end and at finish. `pnpm arena:ai status [--run ID] [--watch]` prints it, and `--watch` notices a run that went silent.

The snapshot is allow-listed and contains:

- run ID, state and stop reason;
- current hand number and street, and completed hands;
- decisions, fallbacks, timeouts, errors and mean latency per model;
- the last table action (seat, model, action, chips added, source);
- chip-audit results;
- information-check counts;
- reported cost, budget charge, cap, requests and refusals.

It never contains cards (hole or board), prompts, model output, rationales, seeds or credentials. A test checks every snapshot for these.

## 5. M2 acceptance criteria (DEVELOPMENT-ROADMAP.md)

| # | Criterion | Status |
|---|---|---|
| 1 | Every scripted mock failure resolves to a legal action with the right source and error class | **Met** (validator 45 and agent 20 tests) |
| 2 | Live run ≥ 200 hands; zero illegal actions; decisions persisted; `usage.cost` on ≥ 95% | **Open.** Only 20 hands so far, accepted as the integration test. There were zero illegal actions. Decisions were stored in the JSON run record, not Postgres (the `--record` option exists but was not used live). `usage.cost` was present on 197 of 215 decisions (91.6%), and every miss was a timeout, which the Qwen fix addresses. |
| 3 | Key absent from the web bundle and from all logs | Logs: **met** (the key is held in a private field, toJSON and inspect hide it, and every run's output was checked). Web bundle: N/A until `apps/web` exists (M3). |
| 4 | No other seat's hole cards in any prompt | **Met**: mock canary, plus a live check of every outgoing prompt |
| 5 | At the cap, the table pauses at the hand boundary; spend ≤ cap plus one decision | **Met** (mock-verified; reservations make it structural) |
| - | Prometheus metrics (`apps/arena/src/metrics.ts`) | **Not implemented.** The status file covers operator visibility for now. |

## 6. Remaining risks

| Risk | Impact | Mitigation and next step |
|---|---|---|
| Qwen budget unproven in play | Medium | 8 probe requests only. Confirm in the next live run. |
| DeepSeek is slow (p95 19 s, 1 timeout in 30) | Medium | Its default reasoning is "high". Watch the timeout rate. A budget or effort pin would be a separate, approved change; none was made here. |
| Llama billed about 20% above its configured price on some providers | Low | Reservations still covered every request (overrun $0). Refresh the price snapshot deliberately (other models' configuration left unchanged as instructed). |
| Winners listed per pot fragment (for example one winner shown with +200, +150, +400) | Low now, visible in M3 | Totals and chip audits are correct. The M3 UI should aggregate per seat, or settle this in the event model before pot animations are built. No rule change implied. |
| Timed-out requests may be billed by some providers | Low | They weren't in this run. The ledger already charges them in full, and the key limit is the hard ceiling. |
| Small sample | Informational | 20 hands support no conclusions about strategy or ranking. |
| Live decisions are not yet in Postgres | Medium for M5 statistics | Use `--record` on the next live run. |
| Single-process budget ledger | Low | One run at a time. A shared ledger needs a database-backed budget before concurrent tables (M4+). |
| Status file is local and unauthenticated | Low | Operator tool only. The M3 gateway must serve spectators from projections, never from this file. |
| Run records (`.arena/runs/*.json`) contain model output and the deciding seat's own cards | Low | Gitignored and local only. Never publish them. |

## 7. M3 readiness

**Ready to start M3 (futuristic table and spectator mode), pending your approval.**

**What M3 builds on, all verified:**
- the M1 engine and TableActor (183k oracle hands, 150k-hand leak canary, crash recovery);
- projections with hole-cam rules;
- the event protocol;
- six live AI seats that never stall a table (timeouts fall back to legal actions);
- the budget controls and the live status that the M3 spectator view will mirror.

**Before or alongside M3:**
1. **M2 closure run.** Recommended: a 200-hand live run with the Qwen budget and `--record`, under a $1 session cap. At about $0.0018 per hand (20 hands ≈ $0.036), the expected cost is about $0.35–0.50. This needs your explicit approval; nothing was started.
2. **Prometheus metrics.** Implement them, or formally defer them to M6 (operations).
3. **Pot display.** Decide how the UI aggregates per-fragment awards (see §6).

**Not started:** no M3 code exists. M3 implementation begins only after your approval.
