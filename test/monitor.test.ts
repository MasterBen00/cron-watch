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
  const fetchMock = vi.fn(async () => fetchImpl(++calls))
  vi.stubGlobal('fetch', fetchMock)
  const env = { DB: db, ALERT_WEBHOOK_URL: 'https://hooks.example.com/x', ALERT_COOLDOWN_MINUTES: '15' } as unknown as Env
  const row = () => db.raw.prepare('SELECT * FROM checks WHERE id = 1').get() as unknown as CheckRow
  const missed = () => (db.raw.prepare("SELECT COUNT(*) AS n FROM pings WHERE kind = 'missed'").get() as { n: number }).n
  return { env, row, missed, fetchMock }
}

afterEach(() => vi.unstubAllGlobals())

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
