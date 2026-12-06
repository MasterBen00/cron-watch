// Pure state machine for a check. No I/O, so it's fully unit-tested (test/lateness.test.ts).
import { nextExpected } from '../../shared/schedule'
import type { CheckStatus, Schedule } from '../../shared/types'

/** The bits of a check that decide its status. */
export interface CheckState {
  paused: boolean
  schedule: Schedule
  graceSeconds: number
  lastPingAt: number | null
  lastPingKind: 'success' | 'fail' | null
  /** Set by /start and cleared by the following success/fail. */
  startedAt: number | null
  /** Oldest unfinished run using an explicit ID. */
  correlatedStartedAt?: number | null
  nextDueAt: number | null
}

export const isRunning = (c: CheckState) => c.startedAt != null

export function oldestStart(c: CheckState): number | null {
  const legacy = isRunning(c) ? c.startedAt : null
  const tagged = c.correlatedStartedAt ?? null
  return legacy == null ? tagged : tagged == null ? legacy : Math.min(legacy, tagged)
}

/**
 * Status of a check at `now`:
 *  - paused: ignored entirely.
 *  - running (a /start with no result yet): down once the run exceeds the grace period.
 *  - new: never pinged, so nothing is expected yet (no alerts until the first ping).
 *  - down: the last ping was an explicit failure, or the next ping is overdue by more than the grace.
 *  - late: the next ping is overdue, but still within the grace period.
 *  - up: otherwise.
 */
export function evaluate(c: CheckState, now: number): CheckStatus {
  if (c.paused) return 'paused'
  const graceMs = c.graceSeconds * 1000
  const startedAt = oldestStart(c)
  if (startedAt != null) {
    // A started run gets `grace` to finish. Until then the check keeps the status it had
    // when the run started (a /start alone never turns a down check up, or vice versa).
    if (now > startedAt + graceMs) return 'down'
    return evaluate({ ...c, startedAt: null, correlatedStartedAt: null }, Math.max(startedAt, c.lastPingAt ?? 0))
  }
  if (c.lastPingAt == null) return 'new'
  if (c.lastPingKind === 'fail') return 'down'
  if (c.nextDueAt == null) return 'up'
  if (now <= c.nextDueAt) return 'up'
  if (now <= c.nextDueAt + graceMs) return 'late'
  return 'down'
}

/** The moment a currently-healthy check will flip to down if nothing arrives (for the UI). */
export function downAt(c: CheckState): number | null {
  if (c.paused) return null
  const graceMs = c.graceSeconds * 1000
  const startedAt = oldestStart(c)
  if (startedAt != null) return startedAt + graceMs
  if (c.lastPingAt == null || c.nextDueAt == null) return null
  return c.nextDueAt + graceMs
}

export type PingSignal = 'success' | 'start' | 'fail'

export interface PingOutcome {
  state: CheckState
  /** Was a success ping overdue when it arrived? */
  late: boolean
  /** Run duration when a /start preceded this result. */
  durationMs: number | null
}

/** Applies one ping to a check's state. Exit code 0 = success, anything else = fail. */
export function applyPing(c: CheckState, signal: PingSignal, now: number): PingOutcome {
  if (signal === 'start') return { state: { ...c, startedAt: Math.max(c.startedAt ?? now, now) }, late: false, durationMs: null }
  const durationMs = c.startedAt != null && c.startedAt <= now ? now - c.startedAt : null
  const late = signal === 'success' && c.nextDueAt != null && now > c.nextDueAt
  return {
    state: {
      ...c,
      lastPingAt: now,
      lastPingKind: signal,
      startedAt: durationMs == null ? c.startedAt : null,
      nextDueAt: nextExpected(c.schedule, now),
    },
    late,
    durationMs,
  }
}

export interface AlertInput {
  next: CheckStatus
  /** Last state we sent an alert for (null = never alerted). */
  lastAlertState: 'down' | 'up' | null
  lastAlertAt: number | null
  now: number
  cooldownMs: number
}

export type AlertAction = null | 'down' | 'recovery'

/**
 * One "down" alert per outage (we remember the last alerted state), a cooldown after any
 * alert to tame flapping (a suppressed "down" is still sent on a later tick once the
 * cooldown is over, if it persists), and a recovery only if we told someone it was down.
 * "late" never alerts: that's what the grace period is for.
 */
export function decideAlert(i: AlertInput): AlertAction {
  if (i.next === 'down') {
    if (i.lastAlertState === 'down') return null
    if (i.lastAlertAt != null && i.now - i.lastAlertAt < i.cooldownMs) return null
    return 'down'
  }
  if (i.next === 'up' && i.lastAlertState === 'down') return 'recovery'
  return null
}

/** Parses the last path segment of /ping/:token/:x into a signal + exit code. */
export function parseSignal(segment: string | undefined): { signal: PingSignal; exitCode: number | null } | null {
  if (segment === undefined || segment === '') return { signal: 'success', exitCode: null }
  if (segment === 'start') return { signal: 'start', exitCode: null }
  if (segment === 'fail') return { signal: 'fail', exitCode: null }
  if (/^\d{1,3}$/.test(segment)) {
    const code = Number(segment)
    if (code > 255) return null
    return { signal: code === 0 ? 'success' : 'fail', exitCode: code }
  }
  return null
}
