# Post-deployment improvements: plan

Date: 2026-10-18. Branch `m4/human-play`. Scope: the owner's three requests, in order. Nothing here is deployed or paid for without the owner's explicit approval.

## 1. Desktop sign-in

### Findings
Sources: production nginx access log, arena container state, local reproduction.

- **No desktop-specific bug.** Every Mac Safari attempt reached the server. The four tries between 06:50:12 and 06:50:47 UTC were checked against the hash and returned **401: the passphrase as received did not match**.
- **The lockout started earlier than it looked.** My own wrong-passphrase test at 06:45:41 came from the same public address (107.115.29.x), so the fifth failure tripped the 5-per-15-minutes lockout.
- **The lockout explained nothing.** Every attempt from 06:50:55 got a generic 429, eleven of them, with no hint of when it would end.
- **The Mac then signed in.** At 07:10:47 Mac Safari succeeded (200) and started a practice game.
- **The arena crashed at 07:05:34** (container restart count 1). An uncaught `Error: Table is stopped` was thrown inside a WebSocket close handler: a seated human's socket closed after their session had finished. The restart also wiped the in-memory lockout counters. Reproduced locally.

### Likely cause of the four 401s
A typed passphrase that differed from the one on the iPhone. Candidates:
- a typo;
- Caps Lock;
- a different keyboard layout or character, such as `ı` vs `i`;
- a different saved password autofilled by the browser.

The form gave no way to see what was typed.

### Fixes
All covered by regression tests.
1. **Crash:** `TableActor.setConnected` is a no-op on a stopped table.
2. **Lockout clarity:** a 401 reports the attempts left; a 429 reports the seconds until retry (with a `Retry-After` header). The form shows a countdown and disables Sign in until then. The limits themselves are unchanged.
3. **Seeing what you type:** a Show/Hide toggle for the passphrase, a Caps Lock warning, and no autocapitalize or autocorrect.
4. **Auth outcome log lines.** Each sign-in logs its result and a masked address (`198.51.100.x`), plus the failure count, so the next case can be diagnosed from logs. The passphrase is never logged.

## 2. Production OpenRouter key

### Current state
`OPENROUTER_API_KEY` is an environment variable from `/opt/ai-poker-arena/shared/.env.production`. Changing it means editing that file and recreating the arena container.

### Proposal
**A key file the arena reads on each use.**
- **Storage:** the key lives in `/opt/ai-poker-arena/shared/secrets/openrouter_api_key` (owner uid 1000, mode 0400).
- **Mount:** it is mounted read-only into the arena container through a Compose secret at `/run/secrets/openrouter_api_key`.
- **Reading:** `main.ts` takes `OPENROUTER_API_KEY_FILE` and re-reads it when it changes, so later key rotations need no restart.
- **Supplying it:** `bin/set-openrouter-key.sh`, which you run yourself with `ssh -t hostinger-vps /opt/ai-poker-arena/bin/set-openrouter-key.sh`.
  - It reads the key with `read -rs`, so the key is not echoed and stays out of history, chat and Git.
  - It checks the format and calls OpenRouter's free `GET /api/v1/key`, which reports the label, credit limit and usage without generating anything.
  - It writes the file atomically and prints only "key stored", the label and the limit.
- **Unchanged:**
  - the $5 ledger and the session caps;
  - the quote and the typed confirmation;
  - "no paid game without approval".

**The ledger.** The production ledger lives in its own volume and has recorded $0 so far. Your local ledger holds the $0.083803 already spent (277 requests). To keep one $5 total, I propose seeding production with a copy of the local ledger (a production change, so it needs approval). Otherwise production would grant a second, fresh $5.

**Recommended:** also set a credit limit on the key in OpenRouter's dashboard. That is the only hard billing cap.

## 3. Configurable AI opponents

### Catalog facts
From `GET /api/v1/models` and `/endpoints`, 2026-10-18. Prices in USD per million tokens (input/output):

| Model | ID | Price | Reasoning | Notes |
|---|---|---|---|---|
| Claude Opus 5.5 | `anthropic/claude-opus-5.5` | 4 / 20 | mandatory, low…max, default high | structured outputs |
| Claude Fable 5.1 | `anthropic/claude-fable-5.1` | 10 / 50 | mandatory, default high | |
| Claude Sonnet 5.5 | `anthropic/claude-sonnet-5.5` | 2 / 10 | mandatory | |
| GPT-6 Sol | `openai/gpt-6-sol` | 2 / 10 | optional (none…max), default medium | |
| GPT-6.1 Sol | `openai/gpt-6.1-sol` | 2 / 10 | mandatory | newer than GPT-6 Sol |
| GPT-6 Astra | `openai/gpt-6-astra` | 10 / 50 | mandatory | 20 / 75 above 272k-token prompts |
| Gemini 4 Argon | `google/gemini-4-argon` | 2 / 10 | mandatory, low/medium/high | reasoning billed at 10 |
| Current six | | | | unchanged and all available |

All are up on every listed provider and support `response_format` and `structured_outputs`, which the agent requires.

**Latency:** the catalog publishes no latency figures (`latency_last_30m` is null). I won't invent numbers. Instead, the UI shows:
- the latency observed in this arena's own **live** decisions, where it has some;
- otherwise a note derived from the catalog ("reasoning is mandatory; higher effort is slower; allow 45 s or more").

### Design
- **Vetted list, never free text.**
  - `config/models.json` becomes the list of models you can choose from. Each entry has the exact catalog ID, its prices, supported reasoning efforts, whether reasoning is mandatory, and an output-token ceiling.
  - Anything else must be added to the file and to MODEL-CONFIGURATION.md.
  - A catalog check (public and free, cached for 10 minutes) marks each model available, missing, deprecated or repriced. Estimates and reservations use the higher of the configured and live prices.
  - A missing, deprecated or unsuitable model can't be selected for live play.
- **Lineup settings,** owner-only:
  - one model per seat (6), each with a reasoning effort (only those the model supports; `none` only where reasoning is optional) and max output tokens (256 to 4096, within the model's ceiling);
  - a decision timeout (10 to 90 s; default 30 s);
  - a per-decision cost cap ($0.005 to $0.25; default $0.02).
  - Validation refuses, for live play, a seat whose single request could cost more than the per-decision cap.
- **Presets:**
  - **Budget:** the current six.
  - **Balanced:** Sonnet 5.5, GPT-6 Sol, Gemini 4 Argon, Haiku 5.5, DeepSeek V4 Flash, GPT-6 Luna.
  - **Frontier:** Opus 5.5, Fable 5.1, GPT-6 Astra, GPT-6.1 Sol, Gemini 4 Argon, Sonnet 5.5, with low effort and a raised cap.
- **Persistence:** server-side, in a new Postgres table `lineup_settings` (migration 0003), keyed by table. Without a database it falls back to a JSON file next to the ledger. That gives the same lineup on every browser and after restarts.
- **Frozen at start:**
  - A session receives an immutable copy of the resolved lineup.
  - The quote carries the lineup's hash, and a live start is refused if the lineup changed after the quote.
  - Changes during a run apply to the next run.
- **Engine, cards, takeover:** unchanged. Agents are still built per seat from the projector's agent view, and the information check still inspects every prompt. Every AI seat stays claimable by a human and is refilled by its lineup model. Agent IDs become per seat, so two seats can use the same family.
- **Cost controls:** unchanged in kind.
  - The quote now shows per-seat cost: worst per request, typical per decision, and typical per hand.
  - The ledger, session cap and typed confirmation are untouched.
  - The per-decision cap is a lineup setting, shown in the quote and the confirmation.
- **Legal-action validation:**
  - Offline: each new model runs through the mock provider and the validator.
  - An owner-only **model check** sends one real decision for one model. It is paid, so it needs the typed confirmation and is capped by the per-decision cap; in practice mode it uses the mock.
  - I won't run live checks without your approval.
- **UI:**
  - a Models button for the owner, with per-seat cards on phones and a table on desktop;
  - presets, catalog status badges and estimates;
  - the Start dialog shows the lineup that will be frozen.

## Testing
- Unit and integration tests:
  - lineup validation and resolution;
  - catalog assessment;
  - persistence across restarts (database and file);
  - frozen lineups;
  - refusing a quote when the lineup changed;
  - a frontier practice game with a human takeover;
  - the crash regression;
  - lockout details.
- Chrome end-to-end tests: the Models dialog and saving.
- WebKit (iPhone and desktop Safari profiles) against a local production rehearsal: sign-in UX (show passphrase, lockout message), the Models dialog on a phone, and practice with a Frontier lineup through the mock.

## Production changes these need
All of them need your approval, and none is made yet:
- a new release (rebuilds and recreates the poker containers only);
- migration 0003;
- the key file, Compose secret and helper script;
- optionally, the ledger seed.

---

# Results (implemented and tested locally; not deployed)

## Tests
| Suite | Result |
|---|---|
| Typecheck (repo + web) | clean |
| Unit and integration (Vitest, with Postgres) | **248/248** (was 221; new: crash regression, lockout details and logging, lineup rules, catalog checks, lineup persistence (file and Postgres), frozen lineups, quote binding, per-seat agents, takeover with a frontier lineup, model check, key file) |
| Browser, Chrome (dev stack, live disabled, catalog check off) | **18/18** (new: Models screen, start dialog lineup, quote per seat, frozen lineup in a game, phone layout) |
| WebKit against a local production rehearsal (the deploy compose stack, owner mode) | **4/4**: iPhone sign-in, iPhone play (seat, cards, sizing, reconnect, leave), **Models on iPhone**, **desktop Safari sign-in** (Show/Hide, no autocorrect, attempts left, session survives reload) |
| Rehearsal checks | migration 0003 applied (4 migrations); the arena container reached the public catalog: **13/13 models available**; key file picked up and dropped **without a restart**; no key in the container environment or logs |

No OpenRouter request was billed: practice uses the mock, live checks were only exercised up to their refusals, and the catalog and key-status endpoints are free.

## Safe desktop Safari verification (after the next deployment)
1. In Safari on the Mac, open `https://poker.usesolvanta.com`, which redirects to `/login`.
2. Type the passphrase and tap **Show**. Compare what is shown with what you type on the iPhone. Look in particular at capitals, `ı`/`i`, smart punctuation, and a trailing space from autofill. Tap **Hide** and press **Sign in**.
3. If it is refused, the message gives the attempts left. **Stop at 2 left.** Check the keyboard layout (menu bar input source) and Caps Lock; the form warns about Caps Lock. Don't keep retrying into the lockout: it says when sign-in opens again.
4. Once signed in, reload. You stay signed in for 30 days (an HttpOnly, Secure, SameSite=Strict cookie that page scripts cannot read).
5. If Safari offers to save the passphrase, use iCloud Keychain so both devices use the identical value.

I can confirm each attempt's outcome from the arena log without seeing the passphrase. The log has lines such as `owner login: wrong passphrase (107.115.29.x, 2/5 in 15 min)`.

## Production changes these need (none made; each needs your approval)
1. **New release.** Build and recreate only the poker containers (`ai-poker-arena` project) with release `f…` (this commit). It brings:
   - the arena crash fix;
   - sign-in clarity;
   - the Models screen;
   - catalog checks;
   - the key-file reader.

   Hermes, BCL and TelefonAI are untouched. A short poker outage (about a minute) happens while the arena and web restart. Migration **0003** (`lineup_settings`, additive) runs automatically at arena start.
2. **Key file mount.** Compose now mounts `/opt/ai-poker-arena/shared/secrets` read-only into the arena. `deploy.sh` creates the directory (owner uid 1000, mode 0500). The `OPENROUTER_API_KEY` line goes from `.env.production`; `SECRETS_DIR` is added.
3. **Your key.** You run `ssh -t hostinger-vps /opt/ai-poker-arena/bin/set-openrouter-key.sh` and paste the key (hidden input). Nothing restarts. Recommended: set a credit limit on the key in OpenRouter first.
4. **Ledger (optional).** Copy your local ledger ($0.083803 spent, 277 requests, $5 total) into the production arena volume, so one $5 budget covers everything. Without it, production starts its own fresh $5.
5. **No change to:** DNS, nginx, certificates, firewall, or the other stacks.
