# Cron Watch

A dead man's switch for scheduled jobs, on a single Cloudflare Worker (Vue 3 + Hono + D1).

Every job pings a secret URL when it runs. If a ping doesn't arrive on schedule (plus a grace
period), or the job reports a failure, Cron Watch sends **one** alert via Telegram and/or a webhook,
and a recovery alert when the job checks in again.

## Features

- **Checks** with a simple period ("every 15 min") or a 5-field cron expression + IANA time zone
  (default `Asia/Dhaka`), plus a grace period. Status: `new` / `up` / `late` / `down` / `paused`.
- **Ping endpoints** (public, by secret token, `GET` or `POST`, respond `OK` immediately):
  - `/ping/:token`: success
  - `/ping/:token/start`: job started (enables run-duration tracking; a run gets `grace` to finish)
  - `/ping/:token/fail`: explicit failure
  - `/ping/:token/:exitCode`: `0` = success, `1-255` = failure
  - A `POST` body (first 10 KB) is saved as the run's log output.
- **Cron sweep** every minute flips overdue checks to `down`, records a "missed" event and alerts.
- **Alerts**: Telegram + generic (Discord-compatible) webhook from secrets, plus an optional
  per-check webhook. One alert per outage, a cooldown against flapping, and a recovery message.
- **Slow runs** (off by default, set per check in the form): a fixed limit in seconds, and/or
  "slower than usual", a multiple (1.5–20) of the median of the last 20 timed successful runs. The
  second needs 5 earlier timed runs and at least 30 seconds of extra time. Slow alerts use the same
  channels and cooldown, never change the check's status, and are sent at most once per run.
- **Admin UI** behind a password: status pills, last ping / next expected, a strip of the last 40
  runs (on time / late / failed / missed), create / edit / pause / delete, copy-paste snippets
  (curl, crontab, GitHub Actions, Spring `@Scheduled` + `RestClient`, Node `fetch`), per-check
  history with duration, exit code and log body, ping-URL rotation.
- **Ping tokens at rest**: the DB never holds a usable token. Each check stores
  `token_hash` = HMAC-SHA256(token) (indexed, used to look pings up) and `token_enc` = AES-GCM
  ciphertext (so the admin UI can still show the URL and snippets). Both keys are derived with HKDF
  from `TOKEN_SECRET` (or `SESSION_SECRET` if unset) under separate labels. Checks created before
  migration 0002 are converted lazily: by the cron sweep, the first admin list, or their next ping.
- **Revocable sessions**: the admin cookie holds a signed id of a row in `sessions` (7 days).
  "Sign out" deletes that row, so a copied cookie stops working; "Sign out everywhere" deletes all
  of them. Expired rows are pruned hourly by the cron.
- **Badge**: `GET /api/badge/:publicId.svg` (shields-style `cron | up`), keyed by a separate
  public id so it never reveals the ping token. `?label=` customises the left side.
- **Migration 0004** adds the "slower than usual" setting. Until it's applied, pings and existing
  checks keep working, but that setting can't be saved.
- **Retention**: last 500 pings per check and 30 days, pruned hourly by the cron.

## Stack

Same as `status`: Vue 3 + vue-router, Vite + `@cloudflare/vite-plugin`, Hono (`worker/index.ts`),
D1 (`migrations/`), Tailwind 4, Fontsource, TypeScript. Cron parsing by
[croner](https://github.com/hexagon/croner), descriptions by [cronstrue](https://github.com/bradymholt/cRonstrue).

```
worker/            Hono app (index.ts), D1 access (db.ts), ping + sweep side effects (monitor.ts)
worker/lib/        Pure logic: lateness state machine, alerts, badge, session, validation
shared/            Types + schedule maths used by both the Worker and the UI
src/               Vue SPA (pages/DashboardPage, pages/CheckPage, components/)
migrations/        D1 schema
test/              Vitest: schedules (period/cron/time zones) and lateness/alert transitions
```

## Run locally

```bash
npm install
cp .dev.vars.example .dev.vars   # then set ADMIN_PASSWORD and SESSION_SECRET
npm run db:migrate:local
npm run dev                      # or: npx vite --port 5604 --strictPort
```

Open the app, sign in with `ADMIN_PASSWORD` from `.dev.vars`, create a check, then:

```bash
curl http://localhost:5604/ping/<token>
# Run the cron sweep once (the dev server doesn't run crons on its own):
curl http://localhost:5604/cdn-cgi/handler/scheduled
```

`npm test` runs the unit tests; `npm run build` type-checks (`vue-tsc -b`) and builds.

## Deploy

1. `npx wrangler d1 create cron-watch-db`, then paste the id into `wrangler.jsonc` (replacing the
   all-zero placeholder).
2. `npm run db:migrate:remote`
3. Secrets:
   ```bash
   npx wrangler secret put ADMIN_PASSWORD
   npx wrangler secret put SESSION_SECRET      # long random string, e.g. openssl rand -hex 32
   npx wrangler secret put TOKEN_SECRET        # recommended, another random string (see below)
   # optional alert channels
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_CHAT_ID
   npx wrangler secret put ALERT_WEBHOOK_URL
   ```
4. Check `vars` in `wrangler.jsonc` (`PUBLIC_URL`, `DEFAULT_TIMEZONE`, `ALERT_COOLDOWN_MINUTES`) and
   make sure the two `ratelimits` `namespace_id`s are unique in your account.
5. `npm run deploy`, then uncomment the `cron.baniamin.com` route (or add the domain in the dashboard).

### Rotating secrets

- `SESSION_SECRET` signs admin cookies. Changing it signs everyone out. If `TOKEN_SECRET` is **not**
  set, it is also the ping-token key, so changing it breaks **every** ping URL (pings get 404 and
  the UI says the URL can't be shown) until you rotate each check's ping URL. Set `TOKEN_SECRET` to
  keep the two independent.
- `TOKEN_SECRET` is the ping-token key. Set it **before** the first deploy that runs migration 0002
  (or before creating checks), and treat it as permanent: changing it, or adding it later when
  tokens were sealed under `SESSION_SECRET`, has the same effect as above.
- Signing out everywhere (header button, or `POST /api/admin/logout-all`) is the way to kill
  sessions without touching any secret.

## How lateness works

- A check is `new` until its first ping, and never goes down before that.
- After a ping, the next one is expected one period later (period checks) or at the next cron
  fire time after the ping (cron checks, in the check's time zone, DST-aware).
- Past that time it's `late`; past that time + grace it's `down`. `late` never alerts.
- `/fail` or a non-zero exit code is `down` immediately.
- After `/start`, the run has `grace` to finish; until then the check keeps the status it had
  when the run started.
- Resuming a paused check resets it to `new`.

The cron runs every minute: each tick is one `SELECT` plus writes only on state changes, so alert
latency stays around a minute at ~1,440 reads/day. (`status` uses 5 minutes because each of its
ticks makes outbound HTTP probes and writes a row per monitor.)

## Licence

The code is open source under the [MIT licence](LICENSE).
