import { describeSchedule } from '../shared/schedule'
import type { AdminCheck, CheckInput, CheckStatus, PingEntry, PingKind, Schedule, StripPoint } from '../shared/types'
import { evaluate, type CheckState } from './lib/lateness'

export interface CheckRow {
  id: number
  token: string
  public_id: string
  name: string
  description: string | null
  schedule_kind: 'period' | 'cron'
  period_seconds: number | null
  cron_expr: string | null
  timezone: string
  grace_seconds: number
  webhook_url: string | null
  paused: number
  status: CheckStatus
  last_ping_at: number | null
  last_ping_kind: 'success' | 'fail' | null
  started_at: number | null
  last_duration_ms: number | null
  next_due_at: number | null
  last_change_at: number | null
  last_alert_at: number | null
  last_alert_state: 'down' | 'up' | null
  created_at: number
  updated_at: number
}

export interface PingRow {
  id: number
  check_id: number
  ts: number
  kind: PingKind
  late: number
  exit_code: number | null
  duration_ms: number | null
  body: string | null
  method: string | null
  source_ip: string | null
  user_agent: string | null
}

/** Strip of recent events shown per check on the dashboard. */
export const STRIP_LENGTH = 40
/** History cap: per check and by age. Keeps a busy 1-minute job at ~500 rows. */
export const MAX_PINGS_PER_CHECK = 500
export const PING_RETENTION_MS = 30 * 86_400_000

export const scheduleOf = (r: CheckRow): Schedule =>
  r.schedule_kind === 'cron'
    ? { kind: 'cron', cronExpr: r.cron_expr ?? '', timezone: r.timezone }
    : { kind: 'period', periodSeconds: r.period_seconds ?? 3600 }

export const stateOf = (r: CheckRow): CheckState => ({
  paused: !!r.paused,
  schedule: scheduleOf(r),
  graceSeconds: r.grace_seconds,
  lastPingAt: r.last_ping_at,
  lastPingKind: r.last_ping_kind,
  startedAt: r.started_at,
  nextDueAt: r.next_due_at,
})

const stripState = (p: Pick<PingRow, 'kind' | 'late'>): StripPoint['state'] =>
  p.kind === 'fail' ? 'failed' : p.kind === 'missed' ? 'missed' : p.late ? 'late' : 'ontime'

export const toAdminCheck = (r: CheckRow, recent: PingRow[], now: number): AdminCheck => ({
  id: r.id,
  token: r.token,
  publicId: r.public_id,
  name: r.name,
  description: r.description,
  schedule: scheduleOf(r),
  graceSeconds: r.grace_seconds,
  webhookUrl: r.webhook_url,
  paused: !!r.paused,
  // Computed live, so "late" shows up between cron ticks too.
  status: evaluate(stateOf(r), now),
  scheduleText: describeSchedule(scheduleOf(r)),
  lastPingAt: r.last_ping_at,
  lastPingKind: r.last_ping_kind,
  startedAt: r.started_at,
  lastDurationMs: r.last_duration_ms,
  nextDueAt: r.next_due_at,
  lastChangeAt: r.last_change_at,
  createdAt: r.created_at,
  recent: recent
    .filter((p) => p.kind !== 'start')
    .sort((a, b) => a.id - b.id)
    .map((p) => ({ ts: p.ts, state: stripState(p), exitCode: p.exit_code })),
})

export const toPingEntry = (p: PingRow): PingEntry => ({
  id: p.id,
  ts: p.ts,
  kind: p.kind,
  late: !!p.late,
  exitCode: p.exit_code,
  durationMs: p.duration_ms,
  body: p.body,
  method: p.method,
  sourceIp: p.source_ip,
  userAgent: p.user_agent,
})

/** Random URL-safe id with `bytes` bytes of entropy. */
export function randomId(bytes: number): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes))
  let s = ''
  for (const b of buf) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export const newToken = () => randomId(18) // 144 bits, 24 chars
export const newPublicId = () => randomId(9) // 12 chars, only identifies the badge

export async function listChecks(db: D1Database): Promise<CheckRow[]> {
  const { results } = await db.prepare('SELECT * FROM checks ORDER BY name COLLATE NOCASE, id').all<CheckRow>()
  return results
}

export async function getCheck(db: D1Database, id: number): Promise<CheckRow | null> {
  return db.prepare('SELECT * FROM checks WHERE id = ?').bind(id).first<CheckRow>()
}

export async function getCheckByToken(db: D1Database, token: string): Promise<CheckRow | null> {
  return db.prepare('SELECT * FROM checks WHERE token = ?').bind(token).first<CheckRow>()
}

export async function getCheckByPublicId(db: D1Database, publicId: string): Promise<CheckRow | null> {
  return db.prepare('SELECT * FROM checks WHERE public_id = ?').bind(publicId).first<CheckRow>()
}

/** The last STRIP_LENGTH result events of every check, grouped by check id. */
export async function recentPings(db: D1Database): Promise<Map<number, PingRow[]>> {
  const { results } = await db
    .prepare(
      `SELECT * FROM (
         SELECT id, check_id, ts, kind, late, exit_code,
                ROW_NUMBER() OVER (PARTITION BY check_id ORDER BY id DESC) AS rn
         FROM pings WHERE kind != 'start'
       ) WHERE rn <= ?`,
    )
    .bind(STRIP_LENGTH)
    .all<PingRow>()
  const map = new Map<number, PingRow[]>()
  for (const r of results) {
    const list = map.get(r.check_id) ?? []
    list.push(r)
    map.set(r.check_id, list)
  }
  return map
}

const scheduleCols = (s: Schedule) =>
  s.kind === 'cron' ? (['cron', null, s.cronExpr, s.timezone] as const) : (['period', s.periodSeconds, null, 'UTC'] as const)

export async function insertCheck(db: D1Database, c: CheckInput, now: number): Promise<number> {
  const [kind, period, cron, tz] = scheduleCols(c.schedule)
  const row = await db
    .prepare(
      `INSERT INTO checks (token, public_id, name, description, schedule_kind, period_seconds, cron_expr, timezone,
         grace_seconds, webhook_url, status, last_change_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?) RETURNING id`,
    )
    .bind(newToken(), newPublicId(), c.name, c.description, kind, period, cron, tz, c.graceSeconds, c.webhookUrl, now, now, now)
    .first<{ id: number }>()
  return row!.id
}

/** Saves edits; the next expected ping is recomputed from the last ping under the new schedule. */
export async function updateCheck(db: D1Database, id: number, c: CheckInput, nextDueAt: number | null, now: number): Promise<void> {
  const [kind, period, cron, tz] = scheduleCols(c.schedule)
  await db
    .prepare(
      `UPDATE checks SET name = ?, description = ?, schedule_kind = ?, period_seconds = ?, cron_expr = ?, timezone = ?,
         grace_seconds = ?, webhook_url = ?, next_due_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(c.name, c.description, kind, period, cron, tz, c.graceSeconds, c.webhookUrl, nextDueAt, now, id)
    .run()
}

/** Pausing silences the check; resuming starts over as "new" so it can't go down before its next ping. */
export async function setPaused(db: D1Database, id: number, paused: boolean, now: number): Promise<void> {
  await db
    .prepare(
      paused
        ? `UPDATE checks SET paused = 1, status = 'paused', last_change_at = ?, updated_at = ? WHERE id = ?`
        : `UPDATE checks SET paused = 0, status = 'new', last_ping_at = NULL, last_ping_kind = NULL, started_at = NULL,
             next_due_at = NULL, last_alert_state = NULL, last_change_at = ?, updated_at = ? WHERE id = ?`,
    )
    .bind(now, now, id)
    .run()
}

export async function rotateToken(db: D1Database, id: number, now: number): Promise<string> {
  const token = newToken()
  await db.prepare('UPDATE checks SET token = ?, updated_at = ? WHERE id = ?').bind(token, now, id).run()
  return token
}

export async function deleteCheck(db: D1Database, id: number): Promise<void> {
  // D1 enforces foreign keys, but delete children explicitly so it never depends on that.
  await db.batch([db.prepare('DELETE FROM pings WHERE check_id = ?').bind(id), db.prepare('DELETE FROM checks WHERE id = ?').bind(id)])
}

/** Retention: drop pings older than 30 days, and anything beyond the newest 500 per check. */
export async function prunePings(db: D1Database, now: number): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM pings WHERE ts < ?').bind(now - PING_RETENTION_MS),
    db
      .prepare(
        `DELETE FROM pings WHERE id IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (PARTITION BY check_id ORDER BY id DESC) AS rn FROM pings
           ) WHERE rn > ?
         )`,
      )
      .bind(MAX_PINGS_PER_CHECK),
  ])
}
