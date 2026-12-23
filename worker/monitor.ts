// Side-effecting half of the state machine: records pings, sweeps for overdue checks, sends alerts.
import { formatDuration } from '../shared/format'
import { describeSchedule, humanSeconds } from '../shared/schedule'
import type { CheckStatus } from '../shared/types'
import { type CheckRow, getCheck, migrateLegacyTokens, prunePings, pruneSessions, recentDurations, scheduleOf, stateOf } from './db'
import { channelsFor, dispatch } from './lib/alerts'
import { applyPing, decideAlert, evaluate, oldestStart, type PingSignal } from './lib/lateness'
import { BASELINE_RUNS, BASELINE_SCAN, MIN_EXTRA_MS, slowerThanUsual } from './lib/slow'
import { tokenKeys, tokenSecret } from './lib/tokens'

export interface PingMeta {
  signal: PingSignal
  runId?: string | null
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
     WHERE id = ? AND last_alert_at IS ? AND last_alert_state IS ? AND ping_revision = ? AND paused = 0`,
  )
    .bind(now, state, row.id, row.last_alert_at, row.last_alert_state, row.ping_revision)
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
export async function recordPing(env: Env, initial: CheckRow, p: PingMeta, now: number, defer?: (work: Promise<void>) => void): Promise<void> {
  let row: CheckRow | null = initial
  for (let attempt = 0; row && attempt < 8; attempt++) {
    if (await writePing(env, row, p, now, defer)) return
    row = await getCheck(env.DB, row.id)
  }
  if (row) throw new Error('Another ping is updating this check. Retry the request.')
}

async function writePing(env: Env, row: CheckRow, p: PingMeta, now: number, defer?: (work: Promise<void>) => void): Promise<boolean> {
  const db = env.DB
  const before = stateOf(row)
  const out = applyPing(before, p.signal, now)
  const current = 'SELECT 1 FROM checks WHERE id = ? AND ping_revision = ?'
  const gate = [row.id, row.ping_revision]
  const statements: D1PreparedStatement[] = []
  if (p.runId) {
    const run = await db.prepare('SELECT started_at, expected_at, finished_at FROM runs WHERE check_id = ? AND run_id = ?')
      .bind(row.id, p.runId).first<{ started_at: number | null; expected_at: number | null; finished_at: number | null }>()
    if (run && (p.signal === 'start' || run.finished_at != null)) return true
    // A tagged ping only matches its own run. The legacy slot stays independent.
    out.state.startedAt = before.startedAt
    if (p.signal === 'start') {
      out.state.correlatedStartedAt = Math.min(before.correlatedStartedAt ?? now, now)
      statements.push(db.prepare(`INSERT INTO runs (check_id, run_id, started_at, expected_at)
        SELECT ?, ?, ?, ? WHERE EXISTS (${current})`).bind(row.id, p.runId, now, before.nextDueAt, ...gate))
    } else {
      const others = await db.prepare('SELECT MIN(started_at) AS oldest FROM runs WHERE check_id = ? AND run_id != ? AND finished_at IS NULL')
        .bind(row.id, p.runId).first<{ oldest: number | null }>()
      out.state.correlatedStartedAt = others?.oldest ?? null
      out.durationMs = run?.started_at != null && run.started_at <= now ? now - run.started_at : null
      const due = run ? run.expected_at : before.nextDueAt
      out.late = p.signal === 'success' && due != null && now > due
      statements.push(db.prepare(`INSERT INTO runs (check_id, run_id, finished_at)
        SELECT ?, ?, ? WHERE EXISTS (${current})
        ON CONFLICT (check_id, run_id) DO UPDATE SET finished_at = excluded.finished_at`).bind(row.id, p.runId, now, ...gate))
    }
  }
  // A delayed request still updates its history, but must not move the check back in time.
  const staleTerminal = p.signal !== 'start' && before.lastPingAt != null && now < before.lastPingAt
  if (staleTerminal) {
    out.state.lastPingAt = before.lastPingAt
    out.state.lastPingKind = before.lastPingKind
    out.state.nextDueAt = before.nextDueAt
  }
  const evaluatedAt = Math.max(now, before.startedAt ?? now, before.correlatedStartedAt ?? now, before.lastPingAt ?? now)
  const next = evaluate(out.state, evaluatedAt)
  statements.push(
    db
      .prepare(
        `INSERT INTO pings (check_id, ts, kind, late, exit_code, duration_ms, body, method, source_ip, user_agent, run_id)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (${current})`,
      )
      .bind(row.id, now, p.signal, out.late ? 1 : 0, p.exitCode, out.durationMs, p.body, p.method, p.ip, p.userAgent, p.runId ?? null, ...gate),
    db
      .prepare(
        `UPDATE checks SET status = ?, last_ping_at = ?, last_ping_kind = ?, started_at = ?, correlated_started_at = ?,
           last_duration_ms = COALESCE(?, last_duration_ms), next_due_at = ?,
           last_change_at = CASE WHEN status != ? THEN ? ELSE last_change_at END, ping_revision = ping_revision + 1
         WHERE id = ? AND ping_revision = ?`,
      )
      .bind(
        next, out.state.lastPingAt, out.state.lastPingKind, out.state.startedAt,
        out.state.correlatedStartedAt ?? null,
        staleTerminal ? null : out.durationMs, out.state.nextDueAt,
        next, evaluatedAt, ...gate,
      ),
  )
  const writes = await db.batch(statements)
  if (writes.at(-1)?.meta.changes !== 1) return false
  if (!row.paused && p.signal !== 'start' && !staleTerminal) {
    const reason = next !== 'down' ? null : oldestStart(out.state) != null && out.state.lastPingKind !== 'fail'
      ? 'An earlier run has not finished'
      : p.signal === 'fail' ? (p.exitCode != null ? `Job exited with code ${p.exitCode}` : 'Job reported a failure') : null
    const persisted = { ...row, last_ping_at: out.state.lastPingAt, ping_revision: row.ping_revision + 1 }
    const notify = async () => {
      await maybeAlert(env, persisted, next, now, { reason, log: p.signal === 'fail' ? p.body : null })
      if (p.signal === 'success' && out.durationMs != null) await maybeSlowAlert(env, persisted, out.durationMs, now)
    }
    if (defer) defer(notify())
    else await notify()
  }
  return true
}

async function maybeSlowAlert(env: Env, row: CheckRow, durationMs: number, now: number) {
  // One alert per run: the fixed limit wins, otherwise compare with the check's usual duration.
  const limit = row.slowdown_seconds
  const multiplier = row.slow_multiplier
  const overLimit = limit != null && durationMs > limit * 1000
  if (!overLimit && (multiplier == null || durationMs < MIN_EXTRA_MS)) return
  const channels = channelsFor(env, row.webhook_url)
  if (!channels.length) return
  let reason: string
  if (overLimit) reason = `Run took ${formatDuration(durationMs)} (limit ${humanSeconds(limit)})`
  else {
    const usual = slowerThanUsual(durationMs, await recentDurations(env.DB, row.id, now, BASELINE_RUNS, BASELINE_SCAN), multiplier!)
    if (usual == null) return
    reason = `Run took ${formatDuration(durationMs)} (usually ${formatDuration(usual)})`
  }
  const claim = await env.DB.prepare(`UPDATE checks SET last_slow_alert_at = ? WHERE id = ? AND paused = 0
    AND ${overLimit ? 'slowdown_seconds' : 'slow_multiplier'} = ? AND (last_slow_alert_at IS NULL OR last_slow_alert_at <= ?)`)
    .bind(now, row.id, overLimit ? limit : multiplier, now - cooldownMs(env)).run()
  if (claim.meta.changes !== 1) return
  const results = await dispatch(channels, { kind: 'slow', checkName: row.name, at: now, lastPingAt: row.last_ping_at,
    reason, link: checkLink(env, row.id) })
  if (results.every((result) => result.error)) {
    await env.DB.prepare('UPDATE checks SET last_slow_alert_at = ? WHERE id = ? AND last_slow_alert_at = ?').bind(row.last_slow_alert_at, row.id, now).run()
  }
}

/** Why a check is down, for the alert and the "missed" history row. */
function missedReason(row: CheckRow, now: number): string {
  const s = stateOf(row)
  const startedAt = oldestStart(s)
  if (startedAt != null) {
    return `Run started ${formatDuration(now - startedAt)} ago and has not finished (grace ${humanSeconds(row.grace_seconds)})`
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
  const { results } = await db.prepare("SELECT * FROM checks WHERE paused = 0 AND (status != 'new' OR started_at IS NOT NULL OR correlated_started_at IS NOT NULL)").all<CheckRow>()
  const statements: D1PreparedStatement[] = []
  let changed = 0
  let alerted = 0

  await Promise.all(
    results.map(async (row) => {
      const next = evaluate(stateOf(row), now)
      const owesAlert = (next === 'down' && row.last_alert_state !== 'down') || (next === 'up' && row.last_alert_state === 'down')
      if (next === row.status && !owesAlert) return

      // Every write below only applies if the check is still exactly as this sweep read it: a ping
      // (or another sweep) that landed meanwhile must not be overwritten with a stale status.
      const unchanged = 'id = ? AND status = ? AND ping_revision = ? AND paused = 0'
      const unchangedArgs = [row.id, row.status, row.ping_revision]

      let reason: string | null = null
      if (next === 'down' && row.status !== 'down') {
        // Missed (or run overran): leave a marker in the history so the strip shows it.
        reason = missedReason(row, now)
        statements.push(
          db
            .prepare(`INSERT INTO pings (check_id, ts, kind, body, run_id) SELECT ?, ?, 'missed', ?,
                (SELECT run_id FROM runs WHERE check_id = ? AND started_at = ? AND finished_at IS NULL ORDER BY run_id LIMIT 1)
              WHERE EXISTS (SELECT 1 FROM checks WHERE ${unchanged})`)
            .bind(row.id, now, reason, row.id, oldestStart(stateOf(row)), ...unchangedArgs),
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
