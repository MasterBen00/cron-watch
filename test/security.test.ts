// Ping tokens at rest (hash + ciphertext, lazy migration) and revocable admin sessions, end to end
// through the Hono app against the real migrations.
import { describe, expect, it } from 'vitest'
import app from '../worker/index'
import { hashToken, tokenKeys } from '../worker/lib/tokens'
import { sweep } from '../worker/monitor'
import { fakeD1 } from './helpers/fake-d1'

const SECRET = 'test-session-secret'
const PASSWORD = 'test-password'
const LEGACY = 'legacyTokenAAAAAAAAAAAA'

function harness(db = fakeD1(), extra: Record<string, string> = {}) {
  const env = { DB: db, ADMIN_PASSWORD: PASSWORD, SESSION_SECRET: SECRET, ...extra } as unknown as Env
  const pending: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext
  const call = async (path: string, init: RequestInit & { cookie?: string } = {}) => {
    const headers = new Headers(init.headers)
    if (init.cookie) headers.set('cookie', init.cookie)
    if (init.body) headers.set('content-type', 'application/json')
    const res = await app.fetch(new Request(`https://cron.test${path}`, { ...init, headers }), env, ctx)
    await Promise.all(pending.splice(0))
    return res
  }
  const json = async <T>(path: string, init: RequestInit & { cookie?: string } = {}) => (await (await call(path, init)).json()) as T
  const login = async () => {
    const res = await call('/api/admin/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) })
    expect(res.status).toBe(200)
    return /cronwatch_session=[^;]+/.exec(res.headers.get('set-cookie') ?? '')![0]
  }
  const rows = () => db.raw.prepare('SELECT * FROM checks').all() as Record<string, unknown>[]
  return { env, db, call, json, login, rows }
}

const newCheck = { name: 'backup', description: null, schedule: { kind: 'period', periodSeconds: 3600 }, graceSeconds: 300, webhookUrl: null }
const post = (body: unknown, cookie?: string) => ({ method: 'POST', body: JSON.stringify(body), cookie })

it('accepts run IDs over HTTP and returns their timed run history to the operator', async () => {
  const h = harness()
  const cookie = await h.login()
  const { id, check } = await h.json<{ id: number; check: { token: string } }>('/api/admin/checks', post(newCheck, cookie))
  const base = `/ping/${check.token}`
  expect((await h.call(`${base}/start?run=bad%20id`)).status).toBe(400)
  expect((await h.call(`${base}/start?run=job-01`)).status).toBe(200)
  expect((await h.call(`${base}/0?run=job-01`)).status).toBe(200)
  const history = await h.json<{ timedRuns: unknown[]; pings: unknown[] }>(`/api/admin/checks/${id}/pings`, { cookie })
  expect(history.pings).toHaveLength(2)
  expect(history.timedRuns).toEqual([expect.objectContaining({ runId: 'job-01', kind: 'success', durationMs: expect.any(Number) })])
})

describe('ping tokens at rest', () => {
  it('stores only a hash + ciphertext for new and rotated checks; pings look up by hash', async () => {
    const h = harness()
    const cookie = await h.login()
    const res = await h.call('/api/admin/checks', post(newCheck, cookie))
    expect(res.status).toBe(201)
    const { id, check } = (await res.json()) as { id: number; check: { token: string } }
    const token = check.token
    expect(token).toMatch(/^[A-Za-z0-9_-]{24}$/)

    const [row] = h.rows()
    expect(JSON.stringify(h.rows())).not.toContain(token)
    expect(row.token_hash).toBe(await hashToken(await tokenKeys(SECRET), token))
    expect(row.token).toBe(`h:${row.token_hash}`)
    expect(row.token_enc).toMatch(/^v1\./)

    // The admin API still shows the (decrypted) token.
    expect((await h.json<{ checks: { token: string }[] }>('/api/admin/checks', { cookie })).checks[0].token).toBe(token)

    expect((await h.call(`/ping/${token}`)).status).toBe(200)
    expect(h.rows()[0].status).toBe('up')
    // What the DB holds is not usable as a token.
    expect((await h.call(`/ping/${String(row.token_hash)}`)).status).toBe(404)

    const rotated = await h.json<{ token: string }>(`/api/admin/checks/${id}/rotate-token`, post({}, cookie))
    expect(rotated.token).not.toBe(token)
    expect(JSON.stringify(h.rows())).not.toContain(rotated.token)
    expect((await h.call(`/ping/${token}`)).status).toBe(404)
    expect((await h.call(`/ping/${rotated.token}`)).status).toBe(200)
    expect((await h.json<{ check: { token: string } }>(`/api/admin/checks/${id}`, { cookie })).check.token).toBe(rotated.token)
  })

  it('uses a dedicated TOKEN_SECRET when set', async () => {
    const h = harness(fakeD1(), { TOKEN_SECRET: 'separate-token-secret' })
    const cookie = await h.login()
    const { check } = await h.json<{ check: { token: string } }>('/api/admin/checks', post(newCheck, cookie))
    expect(h.rows()[0].token_hash).toBe(await hashToken(await tokenKeys('separate-token-secret'), check.token))
    expect(h.rows()[0].token_hash).not.toBe(await hashToken(await tokenKeys(SECRET), check.token))
  })
})

describe('lazy migration of plaintext tokens from before 0002', () => {
  function legacyDb() {
    const db = fakeD1('0001_init.sql')
    db.raw
      .prepare(
        `INSERT INTO checks (id, token, public_id, name, schedule_kind, period_seconds, timezone, grace_seconds, status, created_at, updated_at)
         VALUES (1, ?, 'pub_legacy01', 'old', 'period', 3600, 'UTC', 300, 'new', 0, 0)`,
      )
      .run(LEGACY)
    db.migrateRest('0001_init.sql')
    return db
  }

  it('a not-yet-migrated row still accepts pings, and that ping converts it', async () => {
    const h = harness(legacyDb())
    expect(h.rows()[0].token_hash).toBeNull()
    expect((await h.call(`/ping/${LEGACY}`)).status).toBe(200)
    expect(h.rows()[0].status).toBe('up')
    expect(JSON.stringify(h.rows())).not.toContain(LEGACY)
    expect((await h.call(`/ping/${LEGACY}`)).status).toBe(200) // now found by hash
  })

  it('the cron sweep converts it, and the admin UI still shows the same token', async () => {
    const h = harness(legacyDb())
    await sweep(h.env, Date.now())
    expect(h.rows()[0].token_hash).toBe(await hashToken(await tokenKeys(SECRET), LEGACY))
    expect(JSON.stringify(h.rows())).not.toContain(LEGACY)
    const cookie = await h.login()
    expect((await h.json<{ checks: { token: string }[] }>('/api/admin/checks', { cookie })).checks[0].token).toBe(LEGACY)
  })

  it('the first admin list converts it too', async () => {
    const h = harness(legacyDb())
    const cookie = await h.login()
    expect((await h.json<{ checks: { token: string }[] }>('/api/admin/checks', { cookie })).checks[0].token).toBe(LEGACY)
    expect(JSON.stringify(h.rows())).not.toContain(LEGACY)
  })
})

describe('revocable admin sessions', () => {
  it('logout revokes the session server-side, so a copied cookie gets 401', async () => {
    const h = harness()
    const cookie = await h.login()
    expect((await h.call('/api/admin/checks', { cookie })).status).toBe(200)
    expect((await h.call('/api/admin/logout', post({}, cookie))).status).toBe(200)
    expect((await h.call('/api/admin/checks', { cookie })).status).toBe(401)
    expect((await h.json<{ authenticated: boolean }>('/api/admin/session', { cookie })).authenticated).toBe(false)
  })

  it('rejects a validly signed cookie whose session row is revoked or expired', async () => {
    const h = harness()
    const cookie = await h.login()
    h.db.raw.prepare('DELETE FROM sessions').run()
    expect((await h.call('/api/admin/checks', { cookie })).status).toBe(401)

    const again = await h.login()
    h.db.raw.prepare('UPDATE sessions SET expires_at = ?').run(Date.now() - 1)
    expect((await h.call('/api/admin/checks', { cookie: again })).status).toBe(401)
  })

  it('rejects a cookie with a live session id but a forged signature', async () => {
    const h = harness()
    await h.login()
    const { id } = h.db.raw.prepare('SELECT id FROM sessions').get() as { id: string }
    expect((await h.call('/api/admin/checks', { cookie: `cronwatch_session=${id}.forged` })).status).toBe(401)
  })

  it('"sign out everywhere" revokes every session', async () => {
    const h = harness()
    const a = await h.login()
    const b = await h.login()
    expect((await h.call('/api/admin/logout-all', post({}, a))).status).toBe(200)
    expect((await h.call('/api/admin/checks', { cookie: a })).status).toBe(401)
    expect((await h.call('/api/admin/checks', { cookie: b })).status).toBe(401)
  })

  it('the hourly sweep prunes expired sessions', async () => {
    const h = harness()
    await h.login()
    await h.login()
    const now = Date.parse('2026-11-24T10:00:00Z')
    h.db.raw.prepare('UPDATE sessions SET expires_at = ? WHERE rowid = 1').run(now - 1)
    await sweep(h.env, now)
    expect((h.db.raw.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n).toBe(1)
  })
})
