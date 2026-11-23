import { describe, expect, it } from 'vitest'
import { applyPing, decideAlert, downAt, evaluate, parseSignal, type AlertInput, type CheckState } from '../worker/lib/lateness'

const MIN = 60_000
const T0 = Date.parse('2026-11-23T00:00:00Z')

const fresh = (o: Partial<CheckState> = {}): CheckState => ({
  paused: false,
  schedule: { kind: 'period', periodSeconds: 15 * 60 },
  graceSeconds: 5 * 60,
  lastPingAt: null,
  lastPingKind: null,
  startedAt: null,
  nextDueAt: null,
  ...o,
})

describe('period + grace: up → late → down → up', () => {
  const pinged = applyPing(fresh(), 'success', T0).state

  it('is new until the first ping, and never goes down on its own', () => {
    expect(evaluate(fresh(), T0 + 1000 * MIN)).toBe('new')
  })
  it('the first ping sets the next due time', () => {
    expect(pinged.nextDueAt).toBe(T0 + 15 * MIN)
    expect(evaluate(pinged, T0)).toBe('up')
  })
  it('stays up until the due time (inclusive)', () => {
    expect(evaluate(pinged, T0 + 15 * MIN)).toBe('up')
  })
  it('is late after the due time, within grace', () => {
    expect(evaluate(pinged, T0 + 15 * MIN + 1)).toBe('late')
    expect(evaluate(pinged, T0 + 20 * MIN)).toBe('late')
  })
  it('is down once grace has passed', () => {
    expect(evaluate(pinged, T0 + 20 * MIN + 1)).toBe('down')
    expect(downAt(pinged)).toBe(T0 + 20 * MIN)
  })
  it('a late ping brings it back up, is flagged late, and resets the clock', () => {
    const out = applyPing(pinged, 'success', T0 + 25 * MIN)
    expect(out.late).toBe(true)
    expect(evaluate(out.state, T0 + 25 * MIN)).toBe('up')
    expect(out.state.nextDueAt).toBe(T0 + 40 * MIN)
  })
  it('an on-time ping is not flagged late', () => {
    expect(applyPing(pinged, 'success', T0 + 14 * MIN).late).toBe(false)
  })
})

describe('cron + grace', () => {
  // Daily at 03:00 Dhaka (21:00 UTC), 30 min grace.
  const c = fresh({ schedule: { kind: 'cron', cronExpr: '0 3 * * *', timezone: 'Asia/Dhaka' }, graceSeconds: 30 * 60 })
  const ran = applyPing(c, 'success', Date.parse('2026-11-22T21:00:10Z')).state
  const due = Date.parse('2026-11-23T21:00:00Z')

  it('expects the next run at the next cron time', () => {
    expect(ran.nextDueAt).toBe(due)
  })
  it('walks up → late → down around the next run', () => {
    expect(evaluate(ran, due - MIN)).toBe('up')
    expect(evaluate(ran, due + 10 * MIN)).toBe('late')
    expect(evaluate(ran, due + 31 * MIN)).toBe('down')
  })
  it('recovers on the next ping', () => {
    const back = applyPing(ran, 'success', due + 45 * MIN).state
    expect(evaluate(back, due + 45 * MIN)).toBe('up')
    expect(back.nextDueAt).toBe(Date.parse('2026-11-24T21:00:00Z'))
  })
})

describe('start / fail signals', () => {
  const up = applyPing(fresh(), 'success', T0).state

  it('measures run duration from /start', () => {
    const started = applyPing(up, 'start', T0 + 15 * MIN).state
    const done = applyPing(started, 'success', T0 + 17 * MIN)
    expect(done.durationMs).toBe(2 * MIN)
    expect(done.state.startedAt).toBeNull()
  })
  it('a running job keeps its status until start + grace, then goes down', () => {
    const started = applyPing(up, 'start', T0 + 15 * MIN).state
    // Past next due + grace, but the run is still inside its own grace window.
    expect(evaluate(started, T0 + 19 * MIN)).toBe('up')
    expect(evaluate(started, T0 + 20 * MIN + 1)).toBe('down')
  })
  it('a /start on a down check does not mark it up', () => {
    const started = applyPing(up, 'start', T0 + 60 * MIN).state
    expect(evaluate(started, T0 + 61 * MIN)).toBe('down')
  })
  it('/fail and non-zero exit codes mean down immediately', () => {
    const failed = applyPing(up, 'fail', T0 + 5 * MIN).state
    expect(evaluate(failed, T0 + 5 * MIN)).toBe('down')
    expect(evaluate(applyPing(failed, 'success', T0 + 6 * MIN).state, T0 + 6 * MIN)).toBe('up')
  })
  it('paused checks are always paused', () => {
    expect(evaluate({ ...up, paused: true }, T0 + 1000 * MIN)).toBe('paused')
  })
  it('parses the signal segment', () => {
    expect(parseSignal(undefined)).toEqual({ signal: 'success', exitCode: null })
    expect(parseSignal('start')).toEqual({ signal: 'start', exitCode: null })
    expect(parseSignal('fail')).toEqual({ signal: 'fail', exitCode: null })
    expect(parseSignal('0')).toEqual({ signal: 'success', exitCode: 0 })
    expect(parseSignal('2')).toEqual({ signal: 'fail', exitCode: 2 })
    expect(parseSignal('256')).toBeNull()
    expect(parseSignal('nope')).toBeNull()
  })
})

describe('alerts', () => {
  const base: AlertInput = { next: 'down', lastAlertState: null, lastAlertAt: null, now: T0, cooldownMs: 15 * MIN }
  const decide = (o: Partial<AlertInput>) => decideAlert({ ...base, ...o })

  it('sends exactly one down alert per outage', () => {
    expect(decide({})).toBe('down')
    expect(decide({ lastAlertState: 'down', lastAlertAt: T0 - MIN })).toBeNull()
    expect(decide({ lastAlertState: 'down', lastAlertAt: T0 - 1000 * MIN })).toBeNull()
  })
  it('never alerts for late or new', () => {
    expect(decide({ next: 'late' })).toBeNull()
    expect(decide({ next: 'new' })).toBeNull()
  })
  it('sends a recovery only after a down alert', () => {
    expect(decide({ next: 'up', lastAlertState: 'down', lastAlertAt: T0 - MIN })).toBe('recovery')
    expect(decide({ next: 'up' })).toBeNull()
    expect(decide({ next: 'up', lastAlertState: 'up' })).toBeNull()
  })
  it('respects the cooldown after a recovery (flapping), then sends once it expires', () => {
    expect(decide({ lastAlertState: 'up', lastAlertAt: T0 - 5 * MIN })).toBeNull()
    expect(decide({ lastAlertState: 'up', lastAlertAt: T0 - 16 * MIN })).toBe('down')
  })
})
