// Schedule maths shared by the Worker (lateness) and the UI (live form preview).
// Cron expressions are parsed by `croner` (5-field, Vixie-style OR of day-of-month and
// day-of-week, time-zone aware); `cronstrue` turns them into English.
import { Cron } from 'croner'
import cronstrue from 'cronstrue'
import type { Schedule } from './types'

export const DEFAULT_TIMEZONE = 'Asia/Dhaka'
export const MIN_PERIOD_S = 60
export const MAX_PERIOD_S = 365 * 86_400
export const MIN_GRACE_S = 60
export const MAX_GRACE_S = 7 * 86_400

export function isValidTimezone(tz: string): boolean {
  if (!tz || tz.length > 64) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/** Parses a 5-field cron expression (or @hourly/@daily/…). Throws with a readable message. */
function parseCron(expr: string, timezone: string): Cron {
  const trimmed = expr.trim().replace(/\s+/g, ' ')
  if (!trimmed) throw new Error('Cron expression is required')
  if (!trimmed.startsWith('@') && trimmed.split(' ').length !== 5) {
    throw new Error('Use 5 fields: minute hour day-of-month month day-of-week')
  }
  if (!isValidTimezone(timezone)) throw new Error(`Unknown time zone "${timezone}"`)
  try {
    return new Cron(trimmed, { timezone, mode: '5-part', paused: true })
  } catch (e) {
    throw new Error(`Invalid cron expression: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/** Returns an error message, or null when the schedule is usable. */
export function scheduleError(s: Schedule): string | null {
  if (s.kind === 'period') {
    const p = s.periodSeconds
    if (!Number.isInteger(p) || p < MIN_PERIOD_S || p > MAX_PERIOD_S) return 'Period must be between 1 minute and 365 days'
    return null
  }
  if (s.cronExpr.length > 120) return 'Cron expression is too long'
  try {
    const c = parseCron(s.cronExpr, s.timezone)
    if (!c.nextRun(new Date())) return 'Cron expression never fires'
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

/** When the next ping is expected, given that the job last reported at `from` (epoch ms). */
export function nextExpected(s: Schedule, from: number): number | null {
  if (s.kind === 'period') return from + s.periodSeconds * 1000
  const next = parseCron(s.cronExpr, s.timezone).nextRun(new Date(from))
  return next ? next.getTime() : null
}

/** The next `n` fire times after `from` (for the "next runs" preview). */
export function upcoming(s: Schedule, from: number, n: number): number[] {
  if (s.kind === 'period') return Array.from({ length: n }, (_, i) => from + (i + 1) * s.periodSeconds * 1000)
  return parseCron(s.cronExpr, s.timezone)
    .nextRuns(n, new Date(from))
    .map((d) => d.getTime())
}

/** "15 minutes", "1 hour", "2 days 3 hours" from seconds. */
export function humanSeconds(sec: number): string {
  const units: [number, string][] = [
    [86_400, 'day'],
    [3600, 'hour'],
    [60, 'minute'],
    [1, 'second'],
  ]
  const parts: string[] = []
  let rest = Math.max(0, Math.round(sec))
  for (const [size, name] of units) {
    const q = Math.floor(rest / size)
    if (q) {
      parts.push(`${q} ${name}${q === 1 ? '' : 's'}`)
      rest -= q * size
    }
    if (parts.length === 2) break
  }
  return parts.join(' ') || '0 seconds'
}

/** Human-readable schedule: "Every 15 minutes" / "At 03:00 AM (Asia/Dhaka)". */
export function describeSchedule(s: Schedule): string {
  if (s.kind === 'period') {
    const h = humanSeconds(s.periodSeconds)
    return `Every ${h.startsWith('1 ') && !h.includes(' ', 2) ? h.slice(2) : h}`
  }
  try {
    const text = cronstrue.toString(s.cronExpr.trim(), { use24HourTimeFormat: true, verbose: false })
    return `${text} (${s.timezone})`
  } catch {
    return `${s.cronExpr} (${s.timezone})`
  }
}

/** A crontab expression when the schedule has a matching wall-clock cadence. */
export function crontabFor(s: Schedule): string | null {
  if (s.kind === 'cron') return s.cronExpr.trim()
  const m = s.periodSeconds / 60
  if (!Number.isInteger(m) || m < 1) return null
  if (m < 60 && 60 % m === 0) return m === 1 ? '* * * * *' : `*/${m} * * * *`
  const h = m / 60
  if (Number.isInteger(h) && h < 24 && 24 % h === 0) return h === 1 ? '0 * * * *' : `0 */${h} * * *`
  if (m === 1440) return '0 0 * * *'
  if (m === 10_080) return '0 0 * * 0'
  return null
}
