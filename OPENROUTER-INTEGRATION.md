# OpenRouter Integration

Primary reference: https://openrouter.ai/docs (read 2026-10-17). Pages used:

- Structured Outputs
- Response Healing
- Reasoning Tokens
- Models
- Model Fallbacks
- Provider Selection (the `provider` object in the chat-completion API reference)
- Errors and Debugging

## 1. Scope

- Everything here runs inside `apps/arena` (Node), in `packages/ai`. The browser never talks to OpenRouter.
- `OPENROUTER_API_KEY` exists only in the arena environment.
- Requests go to `POST https://openrouter.ai/api/v1/chat/completions`, non-streaming, with `Authorization: Bearer <key>`. Attribution headers carry the app name and URL.
- Every request sets a `user` field to a hashed table+seat ID, for abuse isolation on the provider side.

## 2. Components (`packages/ai`)

| Module | Responsibility |
|---|---|
| `ModelCatalog` | Fetches `GET /api/v1/models` every 24 h and on admin request, then caches it in Postgres (`ai_models`). Stores `id`, `canonical_slug`, `context_length`, `pricing`, `supported_parameters`, `reasoning` capability and `expiration_date`. Drives capability detection and cost estimates. |
| `PromptBuilder` | Turns an `AgentView` into messages using a versioned, neutral template (`promptVersion`). This is pure, deterministic and snapshot-tested. |
| `OpenRouterClient` | A thin `fetch` wrapper that handles the timeout through `AbortSignal`, classifies errors, honors `Retry-After`, and extracts usage. |
| `ResponseParser` | Extracts the JSON, validates it with zod, and normalizes it to an `AgentIntent`. |
| `ActionResolver` | Maps an `AgentIntent` plus legal actions to a guaranteed-legal action, with a `source` flag. |
| `CostMeter` | Enforces budgets before each call; records the actual cost after it. |
| `DecisionService` | Orchestrates the pieces above within one decision budget. It never throws to the caller and always returns a legal action. |

## 3. Request shape

```jsonc
{
  "model": "<seat.modelId>",            // exact ID; no "~…latest" aliases at rated tables
  "messages": [ {"role":"system", ...}, {"role":"user", ...} ],
  "response_format": {                  // only when the model supports it (see §5)
    "type": "json_schema",
    "json_schema": { "name": "poker_action", "strict": true, "schema": { /* §4 */ } }
  },
  "plugins": [ { "id": "response-healing" } ],   // non-streaming JSON repair
  "provider": {
    "require_parameters": true,         // route only to endpoints that honor response_format
    "allow_fallbacks": true,            // other *providers* of the same model are OK
    "data_collection": "deny"           // operator-configurable; default deny
  },
  "reasoning": { "exclude": true },     // + optional effort / max_tokens per seat config
  "max_tokens": 1200,                   // per-seat cap; must exceed any reasoning budget
  "temperature": 0.7,                   // only if model supports it; otherwise omitted
  "user": "<sha256(tableId:seatNo)>"
}
```

Deliberate choices:

- **No model-level fallbacks.** We never send the `models: [...]` array. A seat must be played by the model it claims, or the comparison means nothing. If the configured model fails, our own legal fallback action applies and is recorded as such.
- **The served model is checked.** We compare the response's `model` field with the requested ID and record the `provider` that served it. On a mismatch, the decision is flagged `model_mismatch` and excluded from rated stats.
- **Reasoning is excluded from the response** (`reasoning.exclude: true`). The model still reasons, and is billed for it, but we never receive, store or display chain-of-thought. This follows the brief's rule that explanations must not be presented as hidden internal reasoning. Per-seat `reasoning.effort` is configurable and recorded with each decision, so comparisons stay like-for-like.
- **`max_tokens` vs reasoning.** OpenRouter documents that reasoning tokens count against `max_tokens` on most providers. We detect "budget consumed by reasoning": `completion_tokens − reasoning_tokens ≈ 0`, with an empty `content`. Such a decision is classified `truncated`, and the catalog warns the operator to raise `max_tokens` or lower effort for that seat.

## 4. Action contract

### Response JSON schema

The schema is generated from zod. Every property is required, as strict mode demands, and `additionalProperties` is false.

```jsonc
{
  "type": "object",
  "properties": {
    "action": { "type": "string", "enum": ["fold", "check", "call", "bet", "raise", "all_in"],
                "description": "Must be one of the legal actions listed in the state." },
    "amount": { "type": ["integer", "null"],
                "description": "For bet/raise: the TOTAL chips you will have committed on this street after the action (\"raise to\"). Null for fold/check/call/all_in." },
    "public_rationale": { "type": "string", "maxLength": 280,
                "description": "One or two sentences explaining the decision to spectators. Shown after the hand." }
  },
  "required": ["action", "amount", "public_rationale"],
  "additionalProperties": false
}
```

### Server-side validation (`ResponseParser` → `ActionResolver`)

1. **HTTP / transport error** → classify (§7). Retry only if the decision budget allows. Otherwise use `fallback_error`.
2. **Extract JSON.** Use `message.content`. If response-healing was unavailable, take the first balanced `{…}` block. Strip code fences. A parse failure becomes `invalid_json`.
3. **zod validate.** Fill a missing `public_rationale` with `""`. Unknown keys are dropped when the schema is non-strict. Any other violation becomes `invalid_schema`.
4. **Normalize the semantics.** None of these mappings change the decision's direction or size:
   - `bet` when facing a bet → `raise`, and `raise` when unopened → `bet`;
   - `call` when there is nothing to call → `check`;
   - `amount` ≥ stack → `all_in`;
   - `check` when facing a bet → **illegal**; it is not mapped to call or fold.
5. **Legality check against the engine's legal set.** One of:
   - legal → `source: "model"`;
   - the bet/raise amount is outside `[min, max]` but the action type is legal → clamp to the nearest bound, `source: "corrected"`, recording the original;
   - an illegal action type → **one repair retry** if ≥ 40% of the decision budget remains. The retry adds a short user message: *"Your previous answer was not legal: <reason>. Choose again from the legal actions."* Otherwise use `fallback_invalid`.
6. **Fallback action** for every failure path: **check if legal, otherwise fold**. It is always legal and never puts chips in.

Every decision is stored in `ai_decisions` with:

- raw content;
- parsed intent;
- final action;
- `source`;
- error class;
- latency;
- usage;
- cost;
- generation ID;
- served model and provider;
- prompt hash;
- `promptVersion`.

## 5. Capability tiers

The model's `supported_parameters`, from the catalog, decides the tier:

| Tier | Condition | Request |
|---|---|---|
| A | `structured_outputs` (or `response_format` plus strict JSON schema) supported | `json_schema` strict + `require_parameters: true` + response-healing |
| B | Only `response_format` `json_object` supported | `json_object` + the schema in the system prompt + response-healing |
| C | Neither | Prompt-only JSON instructions + our tolerant extractor |

The admin UI shows each model's tier. Tier C models are allowed, but their invalid-response rate is shown prominently.

## 6. Neutral prompt (v1)

Every model receives an identical system prompt. There is no persona, no style guidance, and no strategy advice beyond the rules.

> **System.** You are playing six-handed No-Limit Texas Hold'em as one seat in a cash game with play-money chips. Your goal is to maximize your chips over many hands. On each turn you will receive the game state from your seat's perspective and the exact list of legal actions. Reply with a single JSON object matching the required schema and nothing else. For `bet` and `raise`, `amount` is the total you will have committed on this street after acting ("raise to"). Choose only from the legal actions. Your `public_rationale` will be shown to spectators after the hand.

The user message is deterministic, compact structured text built from `AgentView`:

```
HAND #1842  Blinds 50/100  Table: 6-max NLHE  Street: TURN
You: Seat 4 (CO)  Stack 8,450  Hole: Ah Qd
Board: Kc Qs 7h 2d          Pot: 2,300 (main)
Seats (clockwise from button):
  Seat 2 BTN  stack 11,200  in hand   street bet 600
  Seat 3 SB   folded
  Seat 5 BB   stack 4,100   in hand   street bet 0  (to act after you)
  ...
Action this hand:
  PREFLOP: S6 fold, S1 fold, S4 raise to 250, S2 call 250, S3 fold, S5 call 250
  FLOP Kc Qs 7h: S5 check, S4 bet 400, S2 call 400, S5 call 400
  TURN 2d: S5 check, S4 check, S2 bet 600
To call: 600   Min raise to: 1,200   Max: 8,450 (all-in)
LEGAL: fold | call 600 | raise [1,200 … 8,450] | all_in 8,450
```

### Design rules

| Rule | Detail |
|---|---|
| Stateless per decision | Each request contains the full current-hand context. No cross-hand memory in v1, so every model gets exactly the same information. |
| Opponents anonymized | Seat number and position only. No model names, which avoids brand bias. No human/AI distinction either. |
| Display names never in prompts | This prevents prompt injection. |
| Opponent statistics off by default | Operator flag `includePublicOpponentStats`. When on, all seats get identical, publicly derivable stats (VPIP, PFR, hands observed). |
| Versioned prompt | `promptVersion` is part of the analytics key. Changing the template starts a new comparison cohort. |

## 7. Timeouts, retries, errors

**Decision budget:** `seat.timeoutMs`, default 25,000. A single `AbortController` covers the whole decision, retries included.

| Condition (per OpenRouter docs) | Handling |
|---|---|
| `408`, network error, abort | No retry if < 40% of the budget remains → `fallback_timeout` |
| `429`, `503` (with `Retry-After`) | Retry once if `Retry-After` fits in the remaining budget. Also feed the per-model rate limiter. |
| `502` (model down or invalid upstream response) | One retry with jitter if the budget allows |
| `402` insufficient credits / `403` budget or guardrail | No retry. Fallback, then **pause all AI tables** and alert the operator. |
| `400` invalid request or schema unsupported | No retry. Fallback. Mark the model's tier as degraded in the catalog. |
| `200` with empty content / `finish_reason: "length"` | Classify `truncated` (see §3). One repair retry if the budget allows. |
| Moderation flag (`error.metadata`) | Fallback; logged with the provider name |

**Concurrency control:**

- A global semaphore, default 8 in-flight requests.
- A per-model token bucket.
- There is never more than one in-flight decision per table, because turns are sequential.

## 8. Usage, cost and latency tracking

Per decision we record:

| Field | Source |
|---|---|
| `prompt_tokens`, `completion_tokens`, `total_tokens` | `usage` in the response |
| `reasoning_tokens` | `usage.completion_tokens_details.reasoning_tokens` |
| `cached_tokens` | `usage.prompt_tokens_details.cached_tokens` |
| `cost_usd` | `usage.cost` (OpenRouter credits, USD); `cost_details.upstream_inference_cost` when present |
| `cost_estimated` | Our estimate from catalog `pricing`, used only when `usage.cost` is absent; flagged as estimated |
| `generation_id` | Response `id`. A nightly job reconciles a sample through the generation metadata endpoint. |
| `latency_ms` | Wall clock from request start to full response, measured in the arena |
| `attempts` | 1–2 |
| `served_model`, `provider` | Response body |

**Budgets (as built in M2):** `BudgetManager` reserves each request's worst case before sending it. A decision's attempts together are capped at $0.02, and the run total at $5 (persistent ledger). Settlement uses `usage.cost`; see [M2-VERIFICATION.md §3](M2-VERIFICATION.md#3-budget-controls). The original design follows: `CostMeter` holds rolling per-table and global daily USD totals. Before each request it checks:

```
spent + worst_case_estimate(max_tokens × completion price + prompt tokens × prompt price) ≤ cap
```

If the check fails, the table pauses after the current hand. The pending decision gets a fallback action, recorded as `fallback_budget`.

**Metrics** (Prometheus, labeled by model):

- `ai_decision_latency_ms` (histogram);
- `ai_decision_total{source}`;
- `ai_cost_usd_total`;
- `ai_tokens_total{kind}`.

## 9. Future: optional personalities

Not built in v1, but the design leaves room for it:

- `agent_profiles.personality_id` is nullable. A `personalities` table holds a name, a style brief and a version.
- When set, the personality is appended as a clearly separated system-message section. Analytics key on `(model, personality, promptVersion)`, so neutral and persona results are never pooled.
- The UI shows a persona badge on the seat. Neutral seats show none.

## 10. Testing

| Kind | Scope |
|---|---|
| `tools/mock-openrouter` | A local HTTP server mimicking the chat-completions contract. Scripted scenarios: valid JSON, fenced JSON, invalid JSON, illegal action, out-of-range amount, slow (beyond timeout), 429 with `Retry-After`, 502, 402, empty content with reasoning tokens consumed, `model` mismatch. |
| Unit | Parser and resolver tables (≥ 60 cases); budget math; error classification |
| Snapshot | `PromptBuilder` output for fixed views; any change requires bumping `promptVersion` |
| Contract | One opt-in live test per model tier against real OpenRouter, behind `OPENROUTER_LIVE=1`, with a cost cap of $0.05 per run |
| Property | For any `AgentView` and any model output string, `DecisionService` returns an action in `legalActions` |
| Isolation | The prompt for seat *s* never contains any other seat's hole cards. Checked as a canary over 10k simulated hands. |
