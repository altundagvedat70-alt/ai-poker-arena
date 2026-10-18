# Deployment Report: poker.usesolvanta.com (Hostinger VPS)

Date: 2026-10-17 (prepared), **2026-10-18 (deployed)**. Branch `m4/human-play`. **Status: DEPLOYED** at https://poker.usesolvanta.com, owner-only, release `202610180547-f0d0a8f`. Awaiting the owner's iPhone test. See **§11 Production deployment record**.

The §10 items 1–4 were approved by the owner on 2026-10-18 and executed as described in §11. DNS was created by the owner. No OpenRouter key is deployed and no paid game has run.

## 1. Server audit (read-only)

| Item | Finding |
|---|---|
| System | Ubuntu 26.04 LTS, kernel 7.0, **x86_64**, 2 vCPU, 7.7 GiB RAM (**6.4 GiB available**, no swap), disk 96 GB (**79 GB free**) |
| Docker | 29.7.1, Compose v5.4.0; log rotation set globally (10 MB × 3) |
| Running stacks | `bcl` (caddy, n8n, app, pgvector Postgres), `telefonai-demo-factory-staging` (factory + **nginx**), and **`hermes`** (no published ports, data at `/opt/hermes-data`) |
| Ports 80/443 | Owned by **nginx** (`telefonai-demo-factory-staging-nginx-1`). It serves one site (`telefonai-staging.2-24-112-246.sslip.io`) with certbot certificates and an ACME webroot at `/var/www/certbot`. bcl's Caddy listens on **8443** only. |
| Other listeners | sshd :22; monarx-agent on loopback |
| Firewall | ufw **active**, default deny incoming: 22 (rate-limited), 80, 443, 8443 allowed |
| SSH | keys only (`passwordauthentication no`), root `prohibit-password`; fail2ban not installed |
| PostgreSQL | No host Postgres. Only `bcl-postgres-1` (bcl's own; **not touched or reused**). |
| Backups | bcl: nightly `pg_dump` cron (`/opt/bcl/backups`). Hermes: `/opt/hermes-data/backups`. Nothing else. |
| Updates | unattended-upgrades active |
| DNS | `poker.usesolvanta.com` has **no record**; `usesolvanta.com` points to 76.76.21.21 (Vercel) |
| Observation | The staging sslip.io certificate expires **19 Nov 2026**, and no renewal job was found for it. It is not ours, but worth knowing. |

## 2. Architecture

```
iPhone Safari ──https/wss──> nginx (existing, :443, TLS)            [ADD one server block]
                                   │  http://172.16.0.1:8090 (docker0 address: host-only)
                                   ▼
                          ┌─ ai-poker-arena stack (own compose project) ─────────────────────┐
                          │ edge (Caddy, internal)  /live ──> arena:4100 (WebSocket)          │
                          │                         /*    ──> web:3000  (Next.js)             │
                          │ arena  (engine, actors, agents, owner auth, recorder, lease)      │
                          │ web    (pages, server-side proxy routes; no key, no DB)           │
                          │ postgres 16 (dedicated; internal network only; volume)            │
                          │ backup  (nightly pg_dump, 14 days, /opt/ai-poker-arena/backups)   │
                          └───────────────────────────────────────────────────────────────────┘
```

- **Isolation:**
  - **Project and resources:** its own compose project (`ai-poker-arena`), networks, volumes and database. Nothing is shared with Hermes, bcl or telefonai.
  - **Networks:** the `internal` network has **no route out** (Postgres, web app and backups). Only the arena has egress, for OpenRouter.
- **Ports:**
  - **Published:** only the internal edge, bound to `172.16.0.1:8090`. That is the docker0 bridge address: reachable by this host's containers (nginx), not from the internet.
  - **Arena API:** never routed publicly. Only `/live` reaches the arena, and `/api/health`, `/api/state` and `/api/internal/*` return 404 from outside (verified).
- **Health and restarts:** health checks on every service, `restart: unless-stopped`.
- **Resource limits:**

  | Service | CPU | Memory |
  |---|---|---|
  | arena | 1.0 | 1 GB |
  | web | 1.0 | 768 MB |
  | postgres | 1.0 | 768 MB |
  | backup | 0.5 | 256 MB |
  | edge | 0.5 | 128 MB |

  Measured idle: 80 + 75 + 58 + 2 + 29 MB.
- **Images:** pinned (`node:22.23.2-bookworm-slim`, `postgres:16.10-alpine`, `caddy:2.10.2-alpine`); the app runs as the non-root `node` user.
- **Persistence:**
  - `pgdata`: the database;
  - `arena_state`: the budget ledger and run status, so spending limits survive restarts;
  - a host backup directory.
- **Migrations:** applied automatically at arena start (transactional, additive).
- **Ownership:** table-ownership lease key `poker-prod`. Its recovery can only touch this stack's tables (M4).

## 3. Security configuration

**Owner-only access (new, `ARENA_ACCESS_MODE=owner`).** The guest display-name login is not used publicly.

- **Login:**
  - one owner **passphrase**;
  - stored only as an **scrypt** hash (N=32768, salted), generated locally with `pnpm owner:hash` (not echoed, never stored or printed);
  - **lockout:** 5 failures per client per 15 min, and 20 failures overall per hour, which also stops distributed guessing.
- **Session:**
  - a 32-byte token in an **HttpOnly, Secure, SameSite=Strict** cookie, valid 30 days;
  - stored server-side as a SHA-256 hash, and revocable (Sign out ends it and closes its connections).
- **Everything needs it:**
  - **Pages:** redirect to `/login`.
  - **WebSocket:** an unauthenticated connection receives **nothing** (not even the public table) and is closed after 5 s with 4401 (verified). Authentication uses a single-use 60-second ticket.
  - **Routes:** operator controls, cost quote, history and tickets all require the owner session; guest sign-up is refused (403).
- **CSRF:** state-changing routes require the same origin plus a custom header; the cookie is SameSite=Strict.
- **Secrets:**
  - `deploy/.env.production` on the server, mode 600, outside git;
  - the web container gets an allow-listed environment only (no OpenRouter key, no database URL);
  - the client bundle contains no secrets (bundle scan test).
- **Transport:**
  - TLS 1.2/1.3 at nginx, HSTS (1 year);
  - security headers from the edge (nosniff, DENY framing, no-referrer, permissions policy);
  - request bodies capped at 64 KB.
- **Paid inference (Step 6):**
  - **Default:** no OpenRouter key is deployed, so live games are **impossible** until you add one.
  - **With a key:** every live game still needs the cost quote plus the typed confirmation, the $5 ledger with its per-session cap, and the per-decision cap.
  - **No automatic start:** nothing starts on its own.

Tests: `apps/arena/test/owner-access.test.ts` (scrypt, the silent and closed anonymous socket, guest refusal, both lockouts, the authenticated stream), plus the Safari suite below.

## 4. DNS status

Not changed. To do in Namecheap, by you, at go-live: **A record** with host `poker`, value `2.24.112.246`, TTL Automatic. No other records change. `usesolvanta.com` stays on Vercel.

## 5. Proxy and HTTPS evaluation

The public entry (80/443) is the telefonai staging **nginx**. The options:

| Option | Interruption | Verdict |
|---|---|---|
| **A. Add one server block to the existing nginx + graceful `nginx -s reload`** | none (reload keeps connections) | **Recommended** |
| B. A new Caddy on 80/443 in front of everything | moves telefonai behind it; container recreation | Not without a migration plan |
| C. Own Caddy on another port (e.g. `:8444`) | none | URL with a port, extra firewall rule, and a certificate still needs port 80 |

For option A:
- **Server block:** `deploy/nginx/poker.usesolvanta.com.conf`, validated with `nginx -t` on nginx 1.29. It contains only `server_name poker.usesolvanta.com` blocks: an HTTP→HTTPS redirect with the ACME path, and HTTPS with WebSocket upgrade for `/live`.
- **Certificate:** Let's Encrypt via the **existing ACME webroot**. That nginx answers `/.well-known/acme-challenge/` for any host already, so the certificate can be issued *before* the block is added. It is stored alongside theirs, under `live/poker.usesolvanta.com`.
- **Renewal:** a weekly cron of our own (`issue-cert.sh renew`) renews it and reloads nginx.
- **Persistence:** the block is added to their template file (so it survives restarts) and as a `conf.d` drop-in (live now), followed by a graceful reload.
- **Ownership caveat:** that nginx belongs to the Hermes-managed telefonai deployment, which could overwrite the template. See Risks.

## 6. Deployment steps (each needs your approval; none has been run)

1. **You:** create the Namecheap A record above.
2. **Locally:** `pnpm owner:hash`, then type your passphrase (16+ characters). This prints the hash.
3. **Server, staging only:**
   - create `/opt/ai-poker-arena/{shared,releases,backups}`;
   - write `shared/.env.production` (mode 600) from `deploy/.env.production.example`, with generated secrets and your hash;
   - copy a `git archive` tarball of the release.
4. **Server:** `deploy.sh <tarball> <release>`. This builds the images and runs `docker compose -p ai-poker-arena up -d`. Only the new stack starts.
5. **Verify upstream:** `docker exec telefonai-demo-factory-staging-nginx-1 wget -qO- http://172.16.0.1:8090/login`. If the bridge address is unreachable, the fallback is to attach that nginx to our edge network, which also needs approval.
6. **Certificate:** `issue-cert.sh issue <your email>`. This **accepts the Let's Encrypt subscriber agreement**, which needs your OK.
7. **Proxy:** add the server block (template file and conf.d drop-in), `nginx -t`, then `nginx -s reload`. This is a graceful reload, not a restart.
8. **Renewal:** install `/etc/cron.d/poker-cert-renew` (weekly renew and reload).
9. **Live checks:** `https://poker.usesolvanta.com` from your iPhone: login, practice game, Take a Seat, leave. Also run `DEPLOY_BASE_URL=https://poker.usesolvanta.com DEPLOY_OWNER_PASSPHRASE=… pnpm test:deploy` from your Mac.

## 7. Testing results

| Suite | Result |
|---|---|
| Typecheck | clean |
| Unit and integration | **221/221** (owner access, ownership across processes, human play, persistence) |
| Browser (Chrome, dev build) | **14/14** |
| **Production rehearsal** (the same compose stack locally, owner mode, live disabled) | all 5 services healthy; migrations 3/3; anonymous WebSocket **0 messages, closed 4401 at 5 s**; arena API 404 from outside; pages redirect to `/login`; security headers present; arena restart re-acquires the lease and recovers; **backup written and restored** into a scratch database (hands, events, sessions, lease intact) |
| **Safari engine** (Playwright WebKit 26.6, iPhone 15 Pro profile, against the production rehearsal) | **2/2** |

The Safari suite covered:
- login, wrong passphrase refused, HttpOnly + SameSite=Strict cookie unreadable by scripts, guest refused;
- start practice, Take a Seat, private hole cards, countdown, bet sizing (exact amount and clamping);
- a dropped connection (what Safari does when the screen sleeps), with reconnect and the seat restored;
- Leave Table, with the AI returning.

Fixed during rehearsal (each would have broken production):
1. The scrypt hash format used `$`, which Docker Compose interpolates; it now uses colon separators.
2. The arena bound to `127.0.0.1` inside its container, which made the edge return 502; it now uses `ARENA_HOST=0.0.0.0` on the internal network only.
3. On phones the action bar, with its sizing controls, covered your own seat and cards. It is now a compact row (Fold, Check/Call, Raise ▾) with a raise sheet on demand, 44 px touch targets, and 16 px inputs so iOS doesn't zoom.

**Real Mobile Safari:** the iOS Simulator panel needs your "Let Claude use it" permission, which was not granted, so I didn't drive the simulator. The WebKit engine tests stand in until then; please run the live-domain checks from your iPhone after go-live. Screen-sleep and reconnect on a physical phone are part of those checks.

Screenshots: `docs/screenshots/deploy-safari-login.png`, `deploy-safari-my-turn.png`, `deploy-safari-raise-sheet.png`.

## 8. Rollback

- **App:** `deploy/scripts/rollback.sh` returns to the previous release; images are kept per release tag.
- **Full removal:** `deploy/scripts/remove.sh` (add `--purge` to also drop the volumes). Then delete the poker server block from the nginx template and conf.d, and run `nginx -t && nginx -s reload`. Then remove `/etc/cron.d/poker-cert-renew` and the DNS record. Other services are never restarted.
- **Data:** `pg_restore -d arena <dump>` from `/opt/ai-poker-arena/backups`.
- **Proxy:** before editing, keep a copy of the nginx template (`default.conf.template.bak-<date>`). Restore it and reload.

## 9. Remaining risks

| Risk | Note |
|---|---|
| The public nginx belongs to the telefonai/Hermes deployment | A redeploy of that stack could drop our server block or its certificate path. Long-term, a dedicated front proxy for all sites (option B) is cleaner, with a planned change window. |
| Single passphrase | It is strong only if long and unique (16+ characters is enforced at hashing). No second factor yet; passkeys or an identity provider are possible next steps. |
| Shared 2 vCPU host | Limits keep the stack within about 3 GB and 4 CPU-shares at most. A busy Hermes or n8n can still slow games (the turn timers absorb that). |
| No swap on the VPS | Memory limits prevent our stack from exhausting RAM, but the host has no headroom for spikes from other services. |
| Backups are on the same disk | Copy them off-host (for example to the same place as bcl's backups, if those go off-host) for disaster recovery. |
| fail2ban not installed | SSH is keys-only and rate-limited by ufw; app logins have their own lockout. |
| Real-device Safari | Engine-level verified; physical iPhone checks happen after go-live. |
| The staging certificate on the same nginx has no renewal job | Not ours, but if nginx fails to reload because of a broken unrelated config, our reload fails too. `nginx -t` runs first. |

## 10. Approval checklist

Please approve, or adjust, each of these production changes:

1. Create `/opt/ai-poker-arena` and run the `ai-poker-arena` compose stack (new containers only; edge published on `172.16.0.1:8090`).
2. Issue a Let's Encrypt certificate for `poker.usesolvanta.com` (accepts LE terms; tell me the contact email or say "no email").
3. Add the poker server block to the existing nginx (template and conf.d) with a graceful reload.
4. Install the weekly certificate renewal cron.
5. You add the Namecheap A record. I will not touch DNS.
6. Optional, later: add `OPENROUTER_API_KEY` to the server env file for live games (still behind the confirmation and the caps).

## 11. Production deployment record (2026-10-18)

Approved items 1–4 of §10 were executed. Nothing else on the VPS was changed, restarted or recreated.

| Step | Result |
|---|---|
| DNS | `poker` A 2.24.112.246 on both Namecheap nameservers and on 1.1.1.1, 8.8.8.8 and 9.9.9.9; no AAAA; apex still on Vercel |
| Owner hash | Typed by the owner in a local terminal; only the scrypt hash went to the server (the plaintext was never stored; the local hash file was deleted) |
| Secrets | `POSTGRES_PASSWORD` and `ARENA_OPERATOR_TOKEN` generated on the server (`openssl rand -hex 32`) in `/opt/ai-poker-arena/shared/.env.production` (root, 600); `OPENROUTER_API_KEY` empty |
| Stack | `/opt/ai-poker-arena/releases/202610180547-f0d0a8f` (commit `f0d0a8f`, this branch), compose project `ai-poker-arena`; build and start took about 10 minutes; all five services up, four with health checks healthy (backup has none) |
| Database | Its own `postgres:16.10-alpine`; 3 of 3 migrations applied; lease `poker-prod` epoch 1; first backup written at 05:58 UTC |
| Internal routing | From the public nginx: `/login` 200, `/` 307 → `/login`, arena internal API 404 through the edge; `8090` listens on 172.16.0.1 only and times out from the internet |
| Certificate | Let's Encrypt (YE2), CN `poker.usesolvanta.com`, expires 2027-01-16; HTTP-01 through the existing ACME webroot; registered without email (Let's Encrypt no longer sends expiry emails) |
| nginx | Backups in `/opt/ai-poker-arena/nginx-backup-20261018T064218Z/` (template and rendered config). The live config equalled the template rendering; the block was appended to **both** (no separate conf.d file), so a restart or recreate of that container renders the same config. `nginx -t` passed; `nginx -s reload` (graceful). Container not restarted |
| Renewal | `/etc/cron.d/poker-cert-renew`: Mondays 04:17 UTC, `issue-cert.sh renew` (renews within 30 days of expiry, then a graceful reload); `--dry-run` succeeded; log `/opt/ai-poker-arena/cert-renew.log` |
| Public checks | HTTP → HTTPS 301; HSTS, `X-Frame-Options: DENY`, nosniff and `no-referrer` present; `/` 307 → `/login`; wrong passphrase 401; guest sign-up 403 (owner-only); history and control 401, ws-ticket 401, quote 403 without a session; anonymous WSS opened, **0 messages, closed 4401 after 5.4 s**; foreign-origin WebSocket 403 |
| Existing services | hermes, bcl (caddy, n8n, app, postgres) and telefonai (factory, nginx) still show their original uptime (23 h), so none was restarted; hermes restart count 0; no nginx errors after the reload; telefonai HTTPS 200; host load about 0.1, 6 GiB RAM available |

Not verified by me: a successful owner sign-in and play, since only the owner knows the passphrase. That is the iPhone test.

Notes:
- **SSH rate limit:** ufw's `LIMIT` on port 22 refused SSH twice when connections came in quick succession. It cleared after about a minute each time, and services were unaffected. Later work used one multiplexed connection. Use `ControlMaster` or a single session for scripted work.
- **Owner login test:** one wrong-passphrase test was made from the operator's Mac (counts toward that address's 5-per-15-minutes lockout).

### Rollback (production)

1. **Take the site offline at the proxy only:**
   - `B=/opt/ai-poker-arena/nginx-backup-20261018T064218Z`
   - `cat $B/default.conf.template > /opt/telefonai-demo-factory-staging/nginx/default.conf.template` (`cat >` keeps the inode of the bind mount).
   - `docker cp $B/default.conf.rendered telefonai-demo-factory-staging-nginx-1:/etc/nginx/conf.d/default.conf`
   - `docker exec telefonai-demo-factory-staging-nginx-1 nginx -t && docker exec telefonai-demo-factory-staging-nginx-1 nginx -s reload`
2. **Stop the app (keeps data):** `cd /opt/ai-poker-arena/current && docker compose -p ai-poker-arena -f deploy/compose.yaml --env-file deploy/.env.production down`. Add `-v` to also delete data, after taking a backup.
3. **Previous release:** `/opt/ai-poker-arena/bin/rollback.sh`. There is only one release so far.
4. **Renewal:** `rm /etc/cron.d/poker-cert-renew`. To delete the certificate, run `docker run --rm -v /opt/telefonai-demo-factory-staging/letsencrypt:/etc/letsencrypt certbot/certbot:v4.2.0 delete --cert-name poker.usesolvanta.com`.
5. **DNS:** delete the `poker` A record in Namecheap (owner).
