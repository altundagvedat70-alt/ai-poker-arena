# Model Configuration

The configuration lives in [`config/models.json`](config/models.json). It lists every model the owner may seat, plus named presets.

The owner picks the lineup (one model per seat, with reasoning effort and output budget) on the **Models** screen. The default lineup is the **Budget** preset: the six models below, seat *i* playing the *i*-th. See *Choosable models and presets* at the end.

Models are chosen deliberately and **never substituted silently**:

- An unknown model ID is an error.
- OpenRouter model-level fallbacks (`models: [...]`) are never sent.
- A reply served by a different model is flagged `model_mismatch` and excluded from rated statistics.

## Selected models

The catalog was read from `GET https://openrouter.ai/api/v1/models` and per-model `/endpoints` on **2026-10-17**. Prices are USD per 1M tokens.

| Seat | Family | Exact model ID | Canonical slug | Input | Output | Reasoning | Max tokens |
|---|---|---|---|---|---|---|---|
| 0 | OpenAI | `openai/gpt-6-luna` | `openai/gpt-6-luna-20260922` | $0.10 | $0.50 | optional, default medium | 4096 |
| 1 | Anthropic | `anthropic/claude-haiku-5.5` | `anthropic/claude-haiku-5.5-20261007` | $0.10 | $0.50 | optional, default medium | 4096 |
| 2 | Google | `google/gemini-3.1-flash-lite` | `google/gemini-3.1-flash-lite-20260507` | $0.25 | $1.50 (reasoning $1.50) | optional, default minimal | 4096 |
| 3 | DeepSeek | `deepseek/deepseek-v4-flash` | `deepseek/deepseek-v4-flash-20260423` | $0.091 | $0.182 | optional, default high | 4096 |
| 4 | Qwen | `qwen/qwen3.8-flash` | `qwen/qwen3.8-flash-20260826` | $0.15 | $0.47 | on by default; **budget capped at 512 tokens** (see below) | 4096 |
| 5 | Meta | `meta-llama/llama-4-maverick` | `meta-llama/llama-4-maverick-17b-128e-instruct` | $0.1875 | $0.6525 | none | 1024 |

Long-context price overrides apply only above 272k prompt tokens (OpenAI) or 100k (Anthropic). Our prompts are about 1k tokens, so they never apply. The estimator still includes them whenever a prompt could reach that size.

### Selection rationale

All six were chosen on the same criteria:

- available now;
- not deprecated;
- strict JSON-schema structured outputs (`structured_outputs` in `supported_parameters`) on several healthy provider endpoints;
- affordable: every first request fits well under the $0.02 per-decision cap;
- a current, general-purpose model from the family.

`:batch` variants are excluded everywhere: they belong to OpenRouter's asynchronous batch API, which cannot answer a live turn.

| Family | Chosen | Alternatives considered, and why not |
|---|---|---|
| OpenAI | GPT-6 Luna: current small GPT-6 model (2026-09), reasoning optional, 3 OpenAI + Azure + Bedrock endpoints with structured outputs | `gpt-5-nano` (older, reasoning mandatory); `gpt-4.1-nano` (older generation); `gpt-oss-20b` (open-weight, hosted by third parties, not OpenAI's own API) |
| Anthropic | Claude Haiku 5.5: current Haiku (2026-10), same price as Luna | Haiku 4.5 (10× the price); Sonnet (20× the price) |
| Google | Gemini 3.1 Flash Lite: GA, not deprecated, 8 Google endpoints | `gemini-2.5-flash-lite` (deprecated 2026-10-20); `gemini-3.5-flash-lite` (reasoning mandatory, about 1.7× the price); Gemma (not Gemini) |
| DeepSeek | DeepSeek V4 Flash: flat pricing, 12 endpoints with structured outputs | V4.1 Flash (time-of-day surcharges up to 2×); V4 Pro (about 2.3× the price) |
| Qwen | Qwen3.8 Flash: current Qwen flash (2026-08) | Qwen3.7 Flash (no structured outputs); Qwen3.5-9B (deprecated 2026-10-21); Qwen3.5 Flash (older generation) |
| Meta | Llama 4 Maverick: the strongest Llama in the catalog, 4 endpoints | Llama 4 Scout (smaller); Llama 3.3 70B (older generation) |

## Request settings (identical for every model)

| Setting | Value | Why |
|---|---|---|
| Prompt | `neutral-v1`: the same system prompt for all, no persona, no strategy advice | Plan: models develop their own styles |
| `response_format` | `json_schema`, `strict: true`, schema `poker_action` | Structured action contract |
| `provider.require_parameters` | `true` | Route only to endpoints that honour the schema |
| `provider.allow_fallbacks` | `true` | Another *provider* of the same model is fine |
| `provider.data_collection` | `"deny"` | Plan decision D6. Could exclude some endpoints; the smoke test will show it. |
| `models` (model fallbacks) | never sent | A seat must be the model it claims to be |
| `reasoning` | `{ exclude: true }`, effort = provider default; Qwen only: `max_tokens: 512` | Plan decision D5: chain-of-thought is never received, stored or shown |
| `plugins` | `response-healing` | Repairs minor JSON formatting |
| `max_tokens` | 4096 (Llama: 1024) | Room for default reasoning plus the JSON reply |
| Decision timeout | 30 s for the whole decision, retries included | M2 brief |

**Note on fairness.** Default reasoning effort differs by family: DeepSeek defaults to high, Gemini to minimal, Llama has none, and Qwen is capped at a 512-token budget (below). Comparisons therefore measure each model *as served by default*. `config/models.json` can pin `reasoning.effort` per model. Doing so starts a new comparison cohort, so record it.

## Model-specific change: Qwen3.8 Flash reasoning budget (2026-10-17)

**Setting.** `config/models.json` sets `reasoning.maxTokens: 512` for `qwen/qwen3.8-flash` only. The request carries `reasoning: { exclude: true, max_tokens: 512 }`. The prompt is unchanged (`neutral-v1`), and the other five models are unchanged.

**Why.** In the first 20-hand live run, Qwen timed out on 17 of 34 decisions (all streets) at the 30 s decision deadline. Its successful decisions took 5 to 18 s for 207 to 862 completion tokens, nearly all of them reasoning, at about 50 tokens/s. Reasoning is on by default, and longer runs passed the deadline. A model-specific reasoning cap was preferred to raising the global 30 s timeout.

**Which control.** The catalog entry reports `reasoning: { mandatory: false, default_enabled: true, supports_max_tokens: true }` with no `supported_efforts`. That means Qwen takes a reasoning *token budget* (OpenRouter maps `reasoning.max_tokens` to Alibaba's `thinking_budget`), not an effort level. Both endpoints are Alibaba, and both list `reasoning` in `supported_parameters`. OpenRouter accepts an effort or a budget, not both, and the configuration schema enforces this.

**Verified with the provider** (`pnpm arena:ai reasoning-probe --confirm`). Four views captured from a local table (preflop, flop, turn, river) were each sent at budgets 128 and 512. All 8 requests were served by Alibaba:

| Budget | Reasoning tokens reported | Completion tokens | Latency | Result |
|---|---|---|---|---|
| 128 | 128, 128, 128, 128 | 173 to 190 | 3.3 to 8.3 s | 4/4 valid model actions |
| 512 | 161, 512, 512, 512 | 205 to 572 | 3.8 to 12.3 s | 4/4 valid model actions |

The reported reasoning tokens never exceed the budget, and most decisions reach it, so the budget is binding and honoured. The probe cost $0.0016.

**Why 512.** About 570 completion tokens at about 50 tokens/s is roughly 12 s, a 2.5× margin under the 30 s deadline. 1024 would come close to the deadline on slower responses. Quality versus budget has not been measured, which needs a larger live run.

**Comparison cohort.** Qwen results from before this change (default, unlimited reasoning) and after it (512 budget) are separate cohorts and should not be pooled.

## Checking the configuration

```bash
pnpm arena:ai models
```

The check compares every configured model with the live catalog. It reports a missing model, a deprecation, or a price above the configured one, and **never edits the configuration**. To change a model, edit `config/models.json` and this document together.

## Choosable models and presets (2026-10-18)

Added from `GET https://openrouter.ai/api/v1/models` and per-model `/endpoints` on **2026-10-18**. All IDs are exact catalog IDs (no `~…-latest` aliases, no `:batch`). Every model lists `response_format`, `structured_outputs` and `reasoning`, and is up on all of its providers. Prices are USD per 1M tokens.

| Tier | Model | Exact ID | Input / output | Reasoning (catalog) |
|---|---|---|---|---|
| Balanced | Claude Sonnet 5.5 | `anthropic/claude-sonnet-5.5` | $2 / $10 | mandatory; low…max; default high |
| Balanced | GPT-6 Sol | `openai/gpt-6-sol` | $2 / $10 (above 272k-token prompts: $4 / $15) | optional; none…max; default medium |
| Balanced | GPT-6.1 Sol | `openai/gpt-6.1-sol` | $2 / $10 (above 272k-token prompts: $4 / $15) | mandatory; low…max; default medium |
| Balanced | Gemini 4 Argon | `google/gemini-4-argon` | $2 / $10 (reasoning $10) | mandatory; low, medium, high; default medium |
| Frontier | Claude Opus 5.5 | `anthropic/claude-opus-5.5` | $4 / $20 | mandatory; low…max; default high |
| Frontier | Claude Fable 5.1 | `anthropic/claude-fable-5.1` | $10 / $50 | mandatory; low…max; default high |
| Frontier | GPT-6 Astra | `openai/gpt-6-astra` | $10 / $50 (above 272k-token prompts: $20 / $75) | mandatory; low…max; default medium |

New models default to **effort low** and **1024 max output tokens** (lowered from 2048 on 2026-10-18: live answers used 50–81 output tokens, and a 2048-token worst case made each Fable or Astra request reserve about $0.11, ending small-cap games in the first hand). Reasoning tokens count toward that budget. The owner can choose:
- any effort the catalog lists for the model (`none` only where reasoning is optional);
- max output tokens from 256 to 4096 (1024 for Llama 4 Maverick).

**Latency:** the catalog publishes no latency figures, so none are claimed. The Models screen shows two things:
- the median and p90 from this arena's own recorded **live** decisions (practice decisions are excluded);
- a note derived from the catalog: models that always reason are slower, more so at higher effort.

**Catalog check.** The arena re-reads the public catalog (free, no key; cached for 10 minutes). A model that is missing, deprecated or lacks a required parameter is practice-only. If a price rose, estimates and budget reservations use the higher price.

### Presets

| Preset | Seats | Timeout | Per-decision cap |
|---|---|---|---|
| Budget (default) | GPT-6 Luna, Claude Haiku 5.5, Gemini 3.1 Flash Lite, DeepSeek V4 Flash, Qwen3.8 Flash, Llama 4 Maverick | 30 s | $0.02 |
| Balanced | Claude Sonnet 5.5, GPT-6 Sol, Gemini 4 Argon (effort low), Claude Haiku 5.5, DeepSeek V4 Flash, GPT-6 Luna | 45 s | $0.05 |
| Frontier | Claude Opus 5.5, Claude Fable 5.1, GPT-6 Astra, GPT-6.1 Sol, Gemini 4 Argon, Claude Sonnet 5.5 (all effort low) | 60 s | $0.15 |

**Cost check.** In every preset, each seat's worst-case single request (a deliberately large ~2,000-token prompt plus every output token at the highest price) stays below the preset's per-decision cap. The test `packages/ai/test/budget.test.ts` enforces this.

**Owner-editable limits:**
- decision timeout: 10 to 90 s;
- per-decision cap: $0.005 to $0.25.

A seat whose single request could exceed the cap is practice-only. Every live game still needs a quote bound to the lineup's hash, a session cap within the $5 ledger, and the typed confirmation.

### Model check

The Models screen can run **one** decision for one seat on a sample hand, through the same agent, validator and information check as a game:
- **practice:** the local mock; free;
- **live:** billed to the key. It needs the typed phrase `RUN MODEL CHECK`, is capped at the per-decision cap and is recorded in the ledger. It is never run automatically.

