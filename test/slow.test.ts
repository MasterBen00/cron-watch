// "Slower than usual" alerts: the decision, validation, and the ping path against the real schema.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { insertCheck, recentDurations, updateCheck, type CheckRow } from '../worker/db'
import { median, slowerThanUsual } from '../worker/lib/slow'
import { tokenKeys } from '../worker/lib/tokens'
import { validateCheck } from '../worker/lib/validate'
import { recordPing, sweep } from '../worker/monitor'
import { fakeD1 } from './helpers/fake-d1'

const NOW = Date.parse('2026-12-20T10:00:00Z')
const MIN = 60_000

describe('slowerThanUsual', () => {
  const usual = [60_000, 62_000, 58_000, 61_000, 600_000]
  it('uses the median, so one earlier slow run does not hide the next', () => {
    expect(median([3, 1, 2])).toBe(2)
    expect(median([4, 1, 2, 3])).toBe(2.5)
    expect(slowerThanUsual(183_000, usual, 3)).toBe(61_000)
    expect(slowerThanUsual(182_000, usual, 3)).toBeNull()
  })
  it('needs enough runs and at least 30 extra seconds', () => {
    expect(slowerThanUsual(900_000, usual.slice(0, 4), 3)).toBeNull()
    expect(slowerThanUsual(30_000, [2000, 2000, 2000, 2000, 2000], 3)).toBeNull()
    expect(slowerThanUsual(32_000, [2000, 2000, 2000, 2000, 2000], 3)).toBe(2000)
  })
})

describe('validateCheck', () => {
  const base = { name: 'x', schedule: { kind: 'period', periodSeconds: 60 } }
  it('accepts a multiplier or null, and leaves an omitted one out', () => {
    expect(validateCheck({ ...base, slowMultiplier: 2.5 })).toMatchObject({ value: { slowMultiplier: 2.5 } })
    expect(validateCheck({ ...base, slowMultiplier: null })).toMatchObject({ value: { slowMultiplier: null } })
    expect((validateCheck(base) as { value: object }).value).not.toHaveProperty('slowMultiplier')
  })
  it.each([0, 1, 1.4, 21, 'abc', -3])('rejects %s', (slowMultiplier) => {
    expect(validateCheck({ ...base, slowMultiplier })).toHaveProperty('error')
  })
})

function setup({ multiplier = 3 as number | null, history = [60, 60, 60, 60, 60], db = fakeD1() } = {}) {
  db.raw
    .prepare(
      `INSERT INTO checks (id, token, public_id, name, schedule_kind, period_seconds, timezone, grace_seconds, status,
         last_ping_at, last_ping_kind, next_due_at, created_at, updated_at)
       VALUES (1, 'tok_aaaaaaaaaaaaaaaaaaaa', 'pub_aaaaaaaa', 'backup', 'period', 86400, 'UTC', 3600, 'up', ?, 'success', ?, 0, 0)`,
    )
    .run(NOW - 60 * MIN, NOW + 1000 * MIN)
  if (multiplier != null) db.raw.prepare('UPDATE checks SET slow_multiplier = ? WHERE id = 1').run(multiplier)
  history.forEach((s, i) =>
    db.raw.prepare("INSERT INTO pings (check_id, ts, kind, duration_ms) VALUES (1, ?, 'success', ?)").run(NOW - (200 - i) * MIN, s * 1000))
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('ok'))
  vi.stubGlobal('fetch', fetchMock)
  const env = { DB: db, ALERT_WEBHOOK_URL: 'https://hooks.example.com/x', ALERT_COOLDOWN_MINUTES: '15' } as unknown as Env
  const row = () => db.raw.prepare('SELECT * FROM checks WHERE id = 1').get() as unknown as CheckRow
  const ping = (signal: 'start' | 'success' | 'fail', runId: string, at: number) =>
    recordPing(env, row(), { signal, runId, exitCode: null, body: null, method: 'GET', ip: null, userAgent: null }, at)
  const run = async (id: string, start: number, seconds: number, end: 'success' | 'fail' = 'success') => {
    await ping('start', id, start)
    await ping(end, id, start + seconds * 1000)
  }
  const events = () => fetchMock.mock.calls.map((c) => JSON.parse(String(c[1]?.body)).cronWatch as { event: string; reason: string })
  return { db, env, row, ping, run, fetchMock, events }
}

afterEach(() => vi.unstubAllGlobals())

describe('slower-than-usual alerts', () => {
  it('sends one alert per slow run and leaves the status alone', async () => {
    const s = setup()
    await s.run('a', NOW, 240)
    await s.ping('success', 'a', NOW + 250_000) // retried finish
    await sweep(s.env, NOW + 300_000)
    expect(s.events()).toEqual([expect.objectContaining({ event: 'slow', reason: 'Run took 4m (usually 1m)' })])
    expect(s.row()).toMatchObject({ status: 'up', last_alert_state: null, last_alert_at: null })
  })

  it('respects the cooldown', async () => {
    const s = setup()
    await s.run('a', NOW, 240)
    await s.run('b', NOW + 5 * MIN, 240)
    expect(s.events()).toHaveLength(1)
    await s.run('c', NOW + 20 * MIN, 240)
    expect(s.events()).toHaveLength(2)
  })

  it('is off by default and quiet for normal runs, failures and short histories', async () => {
    for (const [options, seconds, end] of [
      [{ multiplier: null }, 900, 'success'],
      [{}, 100, 'success'],
      [{ history: [60, 60, 60, 60] }, 900, 'success'],
    ] as const) {
      const s = setup({ ...options, history: 'history' in options ? [...options.history] : undefined })
      await s.run('a', NOW, seconds, end)
      expect(s.events()).toEqual([])
    }
    const failed = setup()
    await failed.run('a', NOW, 900, 'fail')
    expect(failed.events().map((e) => e.event)).toEqual(['down'])
  })

  it('sends a single alert when the fixed limit is exceeded too', async () => {
    const s = setup()
    s.db.raw.prepare('UPDATE checks SET slowdown_seconds = 120 WHERE id = 1').run()
    await s.run('a', NOW, 240)
    expect(s.events().map((e) => e.reason)).toEqual(['Run took 4m (limit 2 minutes)'])
  })

  it('can alert again after every channel failed', async () => {
    const s = setup()
    s.fetchMock.mockImplementationOnce(async () => new Response('no', { status: 500 }))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await s.run('a', NOW, 240)
    expect(s.row().last_slow_alert_at).toBeNull()
  })

  it('answers the ping before looking at history or sending', async () => {
    const s = setup()
    await s.ping('start', 'a', NOW)
    const deferred: Promise<void>[] = []
    let release = () => {}
    s.fetchMock.mockImplementationOnce(() => new Promise((r) => { release = () => r(new Response('ok')) }))
    await recordPing(s.env, s.row(), { signal: 'success', runId: 'a', exitCode: null, body: null, method: 'GET', ip: null, userAgent: null },
      NOW + 240_000, (work) => deferred.push(work))
    expect(deferred).toHaveLength(1)
    await vi.waitFor(() => expect(s.fetchMock).toHaveBeenCalledTimes(1))
    release()
    await Promise.all(deferred)
  })

  it('reads a bounded, indexed slice of history', async () => {
    const s = setup({ history: Array.from({ length: 150 }, (_, i) => i + 1) })
    const got = await recentDurations(s.env.DB, 1, NOW, 20, 100)
    expect(got).toHaveLength(20)
    expect(got[0]).toBe(150_000)
    const plan = s.db.raw.prepare('EXPLAIN QUERY PLAN SELECT id FROM pings WHERE check_id = 1 ORDER BY id DESC LIMIT 100').all()
    expect(JSON.stringify(plan)).toContain('idx_pings_check_id')
    expect(JSON.stringify(plan)).not.toContain('TEMP B-TREE')
  })
})

describe('before migration 0004', () => {
  it('keeps pings, creating and editing checks working', async () => {
    const db = fakeD1('0003_run_history.sql')
    const s = setup({ multiplier: null, db })
    await s.run('a', NOW, 900)
    expect(s.row().status).toBe('up')
    const input = { name: 'new', description: null, schedule: { kind: 'period' as const, periodSeconds: 60 }, graceSeconds: 60, webhookUrl: null }
    const keys = await tokenKeys('test-secret')
    const { id } = await insertCheck(s.env.DB, keys, { ...input, slowMultiplier: null }, NOW)
    await updateCheck(s.env.DB, id, { ...input, name: 'renamed' }, null, NOW)
    expect(db.raw.prepare('SELECT name FROM checks WHERE id = ?').get(id)).toEqual({ name: 'renamed' })
    db.migrateRest('0003_run_history.sql')
    await updateCheck(s.env.DB, id, { ...input, slowMultiplier: 4 }, null, NOW)
    expect(db.raw.prepare('SELECT slow_multiplier FROM checks WHERE id = ?').get(id)).toEqual({ slow_multiplier: 4 })
    expect((s.row() as CheckRow).slow_multiplier).toBeNull()
  })
})
