// Side-effecting half of the state machine: records pings, sweeps for overdue checks, sends alerts.
import { formatDuration } from '../shared/format'
import { describeSchedule, humanSeconds } from '../shared/schedule'
import type { CheckStatus } from '../shared/types'
import { type CheckRow, migrateLegacyTokens, prunePings, pruneSessions, scheduleOf, stateOf } from './db'
import { channelsFor, dispatch } from './lib/alerts'
import { applyPing, decideAlert, evaluate, isRunning, type PingSignal } from './lib/lateness'
import { tokenKeys, tokenSecret } from './lib/tokens'

export interface PingMeta {
  signal: PingSignal
  exitCode: number | null
  body: string | null
  method: string
  ip: string | null
  userAgent: string | null
}

const cooldownMs = (env: Env) => Math.max(0, Number(env.ALERT_COOLDOWN_MINUTES) || 15) * 60_000
const checkLink = (env: Env, id: number) => (env.PUBLIC_URL ? `${env.PUBLIC_URL.replace(/\/$/, '')}/checks/${id}` : undefined)

/**
 * Sends a down/recovery alert if the state machine says so. Returns true if one was sent.
 *
 * The alert is *claimed* first with a conditional UPDATE on the alert bookkeeping and ping state
 * as this caller read them, so two overlapping cron sweeps, or a sweep racing a ping, can't both
 * send the same alert. If every channel fails, the claim is rolled back so the next tick retries.
 */
async function maybeAlert(
  env: Env,
  row: CheckRow,
  next: CheckStatus,
  now: number,
  detail: { reason?: string | null; log?: string | null },
): Promise<boolean> {
  const action = decideAlert({ next, lastAlertState: row.last_alert_state, lastAlertAt: row.last_alert_at, now, cooldownMs: cooldownMs(env) })
  if (!action) return false
  const channels = channelsFor(env, row.webhook_url)
  if (!channels.length) return false
  const state = action === 'down' ? 'down' : 'up'
  const claim = await env.DB.prepare(
    `UPDATE checks SET last_alert_at = ?, last_alert_state = ?
     WHERE id = ? AND last_alert_at IS ? AND last_alert_state IS ? AND last_ping_at IS ? AND started_at IS ? AND paused = 0`,
  )
    .bind(now, state, row.id, row.last_alert_at, row.last_alert_state, row.last_ping_at, row.started_at)
    .run()
  if (claim.meta.changes !== 1) return false // someone else alerted, or the check changed under us
  const results = await dispatch(channels, {
    kind: action,
    checkName: row.name,
    reason: detail.reason ?? null,
    log: detail.log ?? null,
    scheduleText: describeSchedule(scheduleOf(row)),
    lastPingAt: row.last_ping_at,
    at: now,
    durationMs: action === 'recovery' && row.last_change_at ? now - row.last_change_at : null,
    link: checkLink(env, row.id),
  })
  if (results.some((r) => !r.error)) return true
  await env.DB.prepare('UPDATE checks SET last_alert_at = ?, last_alert_state = ? WHERE id = ? AND last_alert_at IS ? AND last_alert_state IS ?')
    .bind(row.last_alert_at, row.last_alert_state, row.id, now, state)
    .run()
  return false
}

/** Records one ping: history row, new check state, and any down/recovery alert. */
export async function recordPing(env: Env, row: CheckRow, p: PingMeta, now: number): Promise<void> {
  const db = env.DB
  const before = stateOf(row)
  const out = applyPing(before, p.signal, now)
  const next = evaluate(out.state, now)

  if (!row.paused && p.signal !== 'start') {
    const reason =
      p.signal === 'fail' ? (p.exitCode != null ? `Job exited with code ${p.exitCode}` : 'Job reported a failure') : null
    await maybeAlert(env, row, next, now, { reason, log: p.signal === 'fail' ? p.body : null })
  }

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO pings (check_id, ts, kind, late, exit_code, duration_ms, body, method, source_ip, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(row.id, now, p.signal, out.late ? 1 : 0, p.exitCode, out.durationMs, p.body, p.method, p.ip, p.userAgent),
    db
      .prepare(
        `UPDATE checks SET status = ?, last_ping_at = ?, last_ping_kind = ?, started_at = ?,
           last_duration_ms = COALESCE(?, last_duration_ms), next_due_at = ?,
           last_change_at = CASE WHEN status != ? THEN ? ELSE last_change_at END
         WHERE id = ?`,
      )
      .bind(
        next, out.state.lastPingAt, out.state.lastPingKind, out.state.startedAt,
        out.durationMs, out.state.nextDueAt,
        next, now,
        row.id,
      ),
  ]
  await db.batch(statements)
}

/** Why a check is down, for the alert and the "missed" history row. */
function missedReason(row: CheckRow, now: number): string {
  const s = stateOf(row)
  if (isRunning(s)) {
    return `Run started ${formatDuration(now - row.started_at!)} ago and has not finished (grace ${humanSeconds(row.grace_seconds)})`
  }
  const overdue = row.next_due_at ? formatDuration(now - row.next_due_at) : '?'
  return `No ping for ${overdue} past its expected time (grace ${humanSeconds(row.grace_seconds)})`
}

/**
 * Cron entry point. One SELECT, and writes only for checks whose status changed (or whose
 * down alert is still owed after a cooldown / failed send). Prunes history and expired sessions once
 * an hour, and converts any ping tokens still stored in plain text (left from before migration 0002).
 */
export async function sweep(env: Env, now: number): Promise<{ changed: number; alerted: number }> {
  const db = env.DB
  if (tokenSecret(env)) await migrateLegacyTokens(db, await tokenKeys(tokenSecret(env)))
  const { results } = await db.prepare("SELECT * FROM checks WHERE paused = 0 AND (status != 'new' OR started_at IS NOT NULL)").all<CheckRow>()
  const statements: D1PreparedStatement[] = []
  let changed = 0
  let alerted = 0

  await Promise.all(
    results.map(async (row) => {
      const next = evaluate(stateOf(row), now)
      const owesAlert = next === 'down' && row.last_alert_state !== 'down'
      if (next === row.status && !owesAlert) return

      // Every write below only applies if the check is still exactly as this sweep read it: a ping
      // (or another sweep) that landed meanwhile must not be overwritten with a stale status.
      const unchanged = 'id = ? AND status = ? AND last_ping_at IS ? AND started_at IS ? AND paused = 0'
      const unchangedArgs = [row.id, row.status, row.last_ping_at, row.started_at]

      let reason: string | null = null
      if (next === 'down' && row.status !== 'down') {
        // Missed (or run overran): leave a marker in the history so the strip shows it.
        reason = missedReason(row, now)
        statements.push(
          db
            .prepare(`INSERT INTO pings (check_id, ts, kind, body) SELECT ?, ?, 'missed', ? WHERE EXISTS (SELECT 1 FROM checks WHERE ${unchanged})`)
            .bind(row.id, now, reason, ...unchangedArgs),
        )
      } else if (next === 'down') {
        reason = row.last_ping_kind === 'fail' ? 'Job reported a failure' : missedReason(row, now)
      }
      if (await maybeAlert(env, row, next, now, { reason })) alerted++
      if (next === row.status) return
      changed++
      statements.push(
        db
          .prepare(`UPDATE checks SET status = ?, last_change_at = ? WHERE ${unchanged}`)
          .bind(next, now, ...unchangedArgs),
      )
    }),
  )
  if (statements.length) await db.batch(statements)

  // Pruning is a write-heavy query; once an hour is plenty.
  if (new Date(now).getUTCMinutes() === 0) await Promise.all([prunePings(db, now), pruneSessions(db, now)])
  return { changed, alerted }
}
