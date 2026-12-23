import { Hono, type Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { nextExpected } from '../shared/schedule'
import {
  createSessionRow,
  deleteAllSessions,
  deleteCheck,
  deleteSession,
  getCheck,
  getCheckByPublicId,
  getCheckByToken,
  insertCheck,
  listChecks,
  migrateLegacyTokens,
  recentPings,
  revealToken,
  rotateToken,
  sessionActive,
  setPaused,
  stateOf,
  toAdminCheck,
  toPingEntry,
  updateCheck,
  type PingRow,
} from './db'
import { channelsFor, dispatch } from './lib/alerts'
import { renderBadge } from './lib/badge'
import { evaluate, parseSignal } from './lib/lateness'
import { checkPassword, readSessionId, signSessionId } from './lib/session'
import { tokenKeys, tokenSecret } from './lib/tokens'
import { validateCheck } from './lib/validate'
import { recordPing, sweep } from './monitor'

type AppEnv = { Bindings: Env }
const app = new Hono<AppEnv>()

const SESSION_COOKIE = 'cronwatch_session'
const SESSION_TTL_MS = 7 * 86_400_000
/** Only the first ~10 KB of a ping body is kept as the run's log output. */
const MAX_BODY_BYTES = 10_000
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/

const adminConfigured = (env: Env) => !!(env.ADMIN_PASSWORD && env.SESSION_SECRET)
/** Session id from a validly signed cookie (the DB row still decides whether it's live). */
const cookieSessionId = (c: Context<AppEnv>) => readSessionId(getCookie(c, SESSION_COOKIE), c.env.SESSION_SECRET)
const isAdmin = async (c: Context<AppEnv>) => {
  if (!adminConfigured(c.env)) return false
  const id = await cookieSessionId(c)
  return !!id && (await sessionActive(c.env.DB, id, Date.now()))
}
const keysFor = (env: Env) => tokenKeys(tokenSecret(env))
const defaultTz = (env: Env) => env.DEFAULT_TIMEZONE || 'Asia/Dhaka'

app.onError((err, c) => {
  console.error(err)
  return c.json({ error: 'Internal error' }, 500)
})

// ---- Pings (public, by secret token) --------------------------------------

/** Reads at most `max` bytes of the body without buffering the rest. */
async function readCapped(req: Request, max: number): Promise<string | null> {
  if (!req.body) return null
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (size < max) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    size += value.byteLength
  }
  if (size >= max) await reader.cancel().catch(() => {})
  const buf = new Uint8Array(Math.min(size, max))
  let off = 0
  for (const ch of chunks) {
    const part = ch.subarray(0, Math.min(ch.byteLength, buf.byteLength - off))
    buf.set(part, off)
    off += part.byteLength
    if (off >= buf.byteLength) break
  }
  const text = new TextDecoder().decode(buf).trim()
  return text || null
}

const plain = (body: string, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } })

async function handlePing(c: Context<AppEnv>) {
  const token = c.req.param('token') ?? ''
  const parsed = parseSignal(c.req.param('signal'))
  if (!parsed) return plain('invalid signal: use /start, /fail or an exit code 0-255', 400)
  const runId = c.req.query('run') ?? null
  if (runId != null && !/^[A-Za-z0-9_-]{1,64}$/.test(runId)) return plain('invalid run ID: use 1–64 letters, digits, hyphens or underscores', 400)
  if (!TOKEN_RE.test(token)) return plain('not found', 404)
  if (!tokenSecret(c.env)) return plain('not configured', 503)
  if (c.env.PING_LIMITER) {
    const { success } = await c.env.PING_LIMITER.limit({ key: token })
    if (!success) return plain('rate limited', 429)
  }
  const row = await getCheckByToken(c.env.DB, await keysFor(c.env), token)
  if (!row) return plain('not found', 404)

  const now = Date.now()
  const body = c.req.method === 'POST' ? await readCapped(c.req.raw, MAX_BODY_BYTES) : null
  // Acknowledging after the write lets a client safely send the matching terminal ping next.
  // Network alert delivery stays outside the response path.
  try {
    await recordPing(
      c.env,
      row,
      {
        ...parsed,
        runId,
        body,
        method: c.req.method,
        ip: c.req.header('cf-connecting-ip') ?? null,
        userAgent: c.req.header('user-agent')?.slice(0, 200) ?? null,
      },
      now,
      (work) => c.executionCtx.waitUntil(work.catch((e) => console.error('[ping] alert failed', e))),
    )
  } catch (e) {
    console.error('[ping] failed to record', e)
    return plain('could not record ping; retry', 503)
  }
  return plain('OK')
}

app.on(['GET', 'POST'], '/ping/:token', handlePing)
app.on(['GET', 'POST'], '/ping/:token/:signal', handlePing)
app.all('/ping/*', () => plain('not found', 404))

// ---- Public badge (by public id; never reveals the ping token) -------------

app.get('/api/badge/:file', async (c) => {
  const m = /^([A-Za-z0-9_-]{6,32})\.svg$/.exec(c.req.param('file'))
  const row = m ? await getCheckByPublicId(c.env.DB, m[1]) : null
  const label = (c.req.query('label') || 'cron').slice(0, 30)
  const svg = row ? renderBadge(label, evaluate(stateOf(row), Date.now())) : renderBadge(label, 'new').replace('>new<', '>not found<')
  return new Response(svg, {
    status: row ? 200 : 404,
    headers: { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=60, s-maxage=60' },
  })
})

// ---- Admin auth (same scheme as status) ------------------------------------

app.get('/api/admin/session', async (c) => c.json({ configured: adminConfigured(c.env), authenticated: await isAdmin(c) }))

app.post('/api/admin/login', async (c) => {
  if (!adminConfigured(c.env)) return c.json({ error: 'Admin is not configured: set ADMIN_PASSWORD and SESSION_SECRET.' }, 503)
  const ip = c.req.header('cf-connecting-ip') ?? 'local'
  if (c.env.LOGIN_LIMITER) {
    const { success } = await c.env.LOGIN_LIMITER.limit({ key: ip })
    if (!success) return c.json({ error: 'Too many attempts. Try again in a minute.' }, 429)
  }
  const body = await c.req.json<{ password?: unknown }>().catch(() => ({}) as { password?: unknown })
  const password = typeof body.password === 'string' ? body.password : ''
  if (!(await checkPassword(password, c.env.ADMIN_PASSWORD, c.env.SESSION_SECRET))) {
    return c.json({ error: 'Wrong password' }, 401)
  }
  const sessionId = await createSessionRow(c.env.DB, Date.now(), SESSION_TTL_MS)
  setCookie(c, SESSION_COOKIE, await signSessionId(c.env.SESSION_SECRET, sessionId), {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === 'https:',
    sameSite: 'Strict',
    path: '/',
    maxAge: SESSION_TTL_MS / 1000,
  })
  return c.json({ ok: true })
})

// Revokes this session server-side, so a copied cookie stops working too.
app.post('/api/admin/logout', async (c) => {
  const id = adminConfigured(c.env) ? await cookieSessionId(c) : null
  if (id) await deleteSession(c.env.DB, id)
  deleteCookie(c, SESSION_COOKIE, { path: '/' })
  return c.json({ ok: true })
})

// Everything below needs a session. State-changing requests must be JSON, which (with the
// SameSite=Strict cookie) rules out cross-site form posts.
app.use('/api/admin/*', async (c, next) => {
  if (!(await isAdmin(c))) return c.json({ error: 'Unauthorized' }, 401)
  if (c.req.method !== 'GET' && !c.req.header('content-type')?.includes('application/json')) {
    return c.json({ error: 'Expected application/json' }, 415)
  }
  await next()
})

// ---- Admin: checks ---------------------------------------------------------

const idParam = (c: Context<AppEnv>) => {
  const id = Number(c.req.param('id'))
  return Number.isInteger(id) && id > 0 ? id : null
}

// "Sign out everywhere": revokes every admin session, this one included.
app.post('/api/admin/logout-all', async (c) => {
  await deleteAllSessions(c.env.DB)
  deleteCookie(c, SESSION_COOKIE, { path: '/' })
  return c.json({ ok: true })
})

app.get('/api/admin/config', (c) =>
  c.json({
    defaultTimezone: defaultTz(c.env),
    cooldownMinutes: Number(c.env.ALERT_COOLDOWN_MINUTES) || 15,
    channels: channelsFor(c.env).map((ch) => ch.name),
  }),
)

app.get('/api/admin/checks', async (c) => {
  const now = Date.now()
  const keys = await keysFor(c.env)
  const [rows, recent] = await Promise.all([listChecks(c.env.DB), recentPings(c.env.DB)])
  const tokens = await Promise.all(rows.map((r) => revealToken(keys, r)))
  // Rows still holding a plaintext token (from before migration 0002) are converted on first view.
  if (rows.some((r) => !r.token_hash)) await migrateLegacyTokens(c.env.DB, keys)
  return c.json({ now, checks: rows.map((r, i) => toAdminCheck(r, tokens[i], recent.get(r.id) ?? [], now)) })
})

app.post('/api/admin/checks', async (c) => {
  const parsed = validateCheck(await c.req.json().catch(() => null), defaultTz(c.env))
  if ('error' in parsed) return c.json({ error: parsed.error }, 400)
  const { id, token } = await insertCheck(c.env.DB, await keysFor(c.env), parsed.value, Date.now())
  const row = await getCheck(c.env.DB, id)
  return c.json({ id, check: toAdminCheck(row!, token, [], Date.now()) }, 201)
})

app.get('/api/admin/checks/:id', async (c) => {
  const id = idParam(c)
  const row = id ? await getCheck(c.env.DB, id) : null
  if (!row) return c.json({ error: 'Not found' }, 404)
  const recent = await recentPings(c.env.DB)
  const token = await revealToken(await keysFor(c.env), row)
  return c.json({ now: Date.now(), check: toAdminCheck(row, token, recent.get(row.id) ?? [], Date.now()) })
})

app.put('/api/admin/checks/:id', async (c) => {
  const id = idParam(c)
  const row = id ? await getCheck(c.env.DB, id) : null
  if (!id || !row) return c.json({ error: 'Not found' }, 404)
  const parsed = validateCheck(await c.req.json().catch(() => null), defaultTz(c.env))
  if ('error' in parsed) return c.json({ error: parsed.error }, 400)
  const now = Date.now()
  const nextDue = row.last_ping_at != null ? nextExpected(parsed.value.schedule, row.last_ping_at) : null
  // Unchanged: leave the column out, so edits work before migration 0004 too.
  if (parsed.value.slowMultiplier === (row.slow_multiplier ?? null)) delete parsed.value.slowMultiplier
  await updateCheck(c.env.DB, id, parsed.value, nextDue, now)
  return c.json({ ok: true })
})

app.post('/api/admin/checks/:id/pause', async (c) => {
  const id = idParam(c)
  const row = id ? await getCheck(c.env.DB, id) : null
  if (!id || !row) return c.json({ error: 'Not found' }, 404)
  const body = await c.req.json<{ paused?: unknown }>().catch(() => ({}) as { paused?: unknown })
  await setPaused(c.env.DB, id, body.paused === true, Date.now())
  return c.json({ ok: true })
})

app.post('/api/admin/checks/:id/rotate-token', async (c) => {
  const id = idParam(c)
  if (!id || !(await getCheck(c.env.DB, id))) return c.json({ error: 'Not found' }, 404)
  return c.json({ token: await rotateToken(c.env.DB, await keysFor(c.env), id, Date.now()) })
})

app.delete('/api/admin/checks/:id', async (c) => {
  const id = idParam(c)
  if (!id || !(await getCheck(c.env.DB, id))) return c.json({ error: 'Not found' }, 404)
  await deleteCheck(c.env.DB, id)
  return c.json({ ok: true })
})

/** Newest first, 50 per page; pass ?before=<id> for the next page. */
app.get('/api/admin/checks/:id/pings', async (c) => {
  const id = idParam(c)
  if (!id) return c.json({ error: 'Not found' }, 404)
  const before = Number(c.req.query('before')) || Number.MAX_SAFE_INTEGER
  const limit = 50
  const { results } = await c.env.DB.prepare('SELECT * FROM pings WHERE check_id = ? AND id < ? ORDER BY id DESC LIMIT ?')
    .bind(id, before, limit + 1)
    .all<PingRow>()
  const runs = !c.req.query('before') ? await c.env.DB.prepare(`SELECT id, run_id AS runId, ts, kind, duration_ms AS durationMs FROM pings
    WHERE check_id = ? AND duration_ms IS NOT NULL ORDER BY ts DESC, id DESC LIMIT 30`).bind(id).all<import('../shared/types').TimedRun>() : null
  return c.json({ pings: results.slice(0, limit).map(toPingEntry), hasMore: results.length > limit, timedRuns: runs?.results })
})

app.post('/api/admin/test-alert', async (c) => {
  const channels = channelsFor(c.env)
  if (!channels.length) return c.json({ error: 'No alert channel configured (TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID, or ALERT_WEBHOOK_URL).' }, 400)
  const results = await dispatch(channels, { kind: 'test', checkName: 'Cron Watch', reason: null, at: Date.now(), link: c.env.PUBLIC_URL })
  return c.json({ results })
})

app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404))

export default {
  fetch: app.fetch,
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const r = await sweep(env, controller.scheduledTime || Date.now())
        if (r.changed || r.alerted) console.log(`[cron] ${r.changed} status change(s), ${r.alerted} alert(s)`)
      })(),
    )
  },
} satisfies ExportedHandler<Env>
