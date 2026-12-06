import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CheckRow } from '../worker/db'
import { recordPing, sweep } from '../worker/monitor'
import { fakeD1 } from './helpers/fake-d1'

const NOW = Date.parse('2026-11-24T10:00:00Z')
const MIN = 60_000

function setup(fetchImpl: (n: number) => Promise<Response> | Response = () => new Response('ok')) {
  const db = fakeD1()
  db.raw
    .prepare(
      `INSERT INTO checks (id, token, public_id, name, schedule_kind, period_seconds, timezone, grace_seconds, status,
         last_ping_at, last_ping_kind, next_due_at, created_at, updated_at)
       VALUES (1, 'tok_aaaaaaaaaaaaaaaaaaaa', 'pub_aaaaaaaa', 'backup', 'period', 60, 'UTC', 60, 'up', ?, 'success', ?, 0, 0)`,
    )
    .run(NOW - 10 * MIN, NOW - 9 * MIN)
  let calls = 0
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => fetchImpl(++calls))
  vi.stubGlobal('fetch', fetchMock)
  const env = { DB: db, ALERT_WEBHOOK_URL: 'https://hooks.example.com/x', ALERT_COOLDOWN_MINUTES: '15' } as unknown as Env
  const row = () => db.raw.prepare('SELECT * FROM checks WHERE id = 1').get() as unknown as CheckRow
  const missed = () => (db.raw.prepare("SELECT COUNT(*) AS n FROM pings WHERE kind = 'missed'").get() as { n: number }).n
  return { env, row, missed, fetchMock, db }
}

afterEach(() => vi.unstubAllGlobals())

const ping = (signal: 'start' | 'success' | 'fail', runId?: string) => ({ signal, runId, exitCode: null, body: null, method: 'GET', ip: null, userAgent: null })

describe('run IDs', () => {
  it('pairs overlapping starts and finishes without mixing durations or resetting the due time for an open run', async () => {
    const { env, row, db } = setup()
    db.raw.prepare('UPDATE checks SET next_due_at = ? WHERE id = 1').run(NOW + 15_000)
    await recordPing(env, row(), ping('start', 'first'), NOW)
    await recordPing(env, row(), ping('start', 'second'), NOW + 5000)
    await recordPing(env, row(), ping('success', 'second'), NOW + 10_000)
    await recordPing(env, row(), ping('success', 'first'), NOW + 20_000)
    expect(db.raw.prepare('SELECT run_id, duration_ms, late FROM pings WHERE kind = \'success\' ORDER BY id').all()).toEqual([
      { run_id: 'second', duration_ms: 5000, late: 0 },
      { run_id: 'first', duration_ms: 20_000, late: 1 },
    ])
  })

  it('keeps no-ID pings working alongside tagged runs and ignores duplicate terminal retries', async () => {
    const { env, row, db } = setup()
    await recordPing(env, row(), ping('start'), NOW)
    await recordPing(env, row(), ping('start', 'tagged'), NOW + 1000)
    await recordPing(env, row(), ping('success'), NOW + 2000)
    await Promise.all([
      recordPing(env, row(), ping('success', 'tagged'), NOW + 8000),
      recordPing(env, row(), ping('success', 'tagged'), NOW + 8000),
    ])
    expect(db.raw.prepare('SELECT duration_ms FROM pings WHERE kind = \'success\' ORDER BY id').all()).toEqual([{ duration_ms: 2000 }, { duration_ms: 7000 }])
  })

  it('attributes an unfinished-run timeout to the outstanding run', async () => {
    const { env, row, db } = setup()
    await recordPing(env, row(), ping('success'), NOW)
    await recordPing(env, row(), ping('start', 'outstanding'), NOW + 1000)
    await recordPing(env, row(), ping('start', 'sibling'), NOW + 3000)
    await recordPing(env, row(), ping('success', 'sibling'), NOW + 4000)
    await sweep(env, NOW + 62_000)
    expect(db.raw.prepare("SELECT run_id FROM pings WHERE kind = 'missed'").get()).toEqual({ run_id: 'outstanding' })
  })

  it('alerts for a successful slow run without changing health and respects the slowdown cooldown', async () => {
    const { env, row, db, fetchMock } = setup()
    db.raw.prepare('UPDATE checks SET slowdown_seconds = 5 WHERE id = 1').run()
    await recordPing(env, row(), ping('start', 'first'), NOW)
    await recordPing(env, row(), ping('success', 'first'), NOW + 8000)
    await recordPing(env, row(), ping('start', 'second'), NOW + 9000)
    await recordPing(env, row(), ping('success', 'second'), NOW + 16_000)
    expect(row().status).toBe('up')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).cronWatch.event).toBe('slow')
  })

  it('does not consume a newer legacy start or replace a known runtime with a delayed older finish', async () => {
    const { env, row, db } = setup()
    await recordPing(env, row(), ping('start'), NOW)
    await recordPing(env, row(), ping('success'), NOW + 1000)
    const stale = row()
    await recordPing(env, row(), ping('start'), NOW + 4000)
    await recordPing(env, stale, ping('success'), NOW + 3000)
    expect(row().started_at).toBe(NOW + 4000)
    expect(row().last_duration_ms).toBe(1000)
    expect(db.raw.prepare('SELECT duration_ms FROM pings ORDER BY id DESC LIMIT 1').get()).toEqual({ duration_ms: null })
  })

  it('never reports a duration when a tagged finish has an earlier timestamp than its start', async () => {
    const { env, row, db } = setup()
    await recordPing(env, row(), ping('start', 'job'), NOW + 2000)
    await recordPing(env, row(), ping('success', 'job'), NOW + 1000)
    await recordPing(env, row(), ping('start', 'job'), NOW + 3000)
    expect(row().correlated_started_at).toBeNull()
    expect(db.raw.prepare('SELECT duration_ms FROM pings WHERE kind = \'success\'').all()).toEqual([{ duration_ms: null }])
  })

  it('closes an older legacy run without replacing the latest tagged result', async () => {
    const { env, row, db } = setup()
    await recordPing(env, row(), ping('start'), NOW)
    await recordPing(env, row(), ping('start', 'tagged'), NOW + 1000)
    await recordPing(env, row(), ping('success', 'tagged'), NOW + 6000)
    await recordPing(env, row(), ping('success'), NOW + 3000)
    expect(row()).toMatchObject({ started_at: null, last_ping_at: NOW + 6000, last_duration_ms: 5000 })
    expect(db.raw.prepare('SELECT duration_ms FROM pings ORDER BY id DESC LIMIT 1').get()).toEqual({ duration_ms: 3000 })
  })
})

describe('sweep (against the real schema)', () => {
  it('overlapping sweeps send one down alert and write one missed marker', async () => {
    const { env, row, missed, fetchMock } = setup()
    await Promise.all([sweep(env, NOW), sweep(env, NOW)])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(row().status).toBe('down')
    expect(row().last_alert_state).toBe('down')
    expect(missed()).toBe(1)
    await sweep(env, NOW + MIN)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a ping that lands while the sweep is alerting is not overwritten with a stale "down"', async () => {
    let s: ReturnType<typeof setup>
    s = setup(async (n) => {
      if (n === 1) {
        // The job pings while the down alert is in flight.
        await recordPing(s.env, s.row(), { signal: 'success', exitCode: null, body: null, method: 'GET', ip: null, userAgent: null }, NOW + 1000)
      }
      return new Response('ok')
    })
    await sweep(s.env, NOW)
    expect(s.row().status).toBe('up')
    expect(s.row().last_ping_at).toBe(NOW + 1000)
    // The down alert went out, so the ping sent the matching recovery.
    expect(s.fetchMock).toHaveBeenCalledTimes(2)
    expect(s.row().last_alert_state).toBe('up')
  })

  it('a failed send releases the claim so the next tick retries', async () => {
    let fail = true
    const { env, row, fetchMock } = setup(() => (fail ? new Response('nope', { status: 500 }) : new Response('ok')))
    await sweep(env, NOW)
    expect(row().status).toBe('down')
    expect(row().last_alert_state).toBeNull()
    fail = false
    await sweep(env, NOW + MIN)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(row().last_alert_state).toBe('down')
  })
})
