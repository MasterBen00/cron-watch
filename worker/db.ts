import { describeSchedule } from '../shared/schedule'
import type { AdminCheck, CheckInput, CheckStatus, PingEntry, PingKind, Schedule, StripPoint } from '../shared/types'
import { evaluate, type CheckState } from './lib/lateness'
import { decryptToken, hashToken, sealToken, type TokenKeys } from './lib/tokens'

export interface CheckRow {
  id: number
  /** Legacy plaintext token; after migration only a non-secret placeholder ("h:<token_hash>"). */
  token: string
  token_hash: string | null
  token_enc: string | null
  public_id: string
  name: string
  description: string | null
  schedule_kind: 'period' | 'cron'
  period_seconds: number | null
  cron_expr: string | null
  timezone: string
  grace_seconds: number
  webhook_url: string | null
  slowdown_seconds: number | null
  last_slow_alert_at: number | null
  /** Missing until migration 0004 is applied. */
  slow_multiplier?: number | null
  ping_revision: number
  correlated_started_at: number | null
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
  run_id: string | null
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
  correlatedStartedAt: r.correlated_started_at,
  nextDueAt: r.next_due_at,
})

const stripState = (p: Pick<PingRow, 'kind' | 'late'>): StripPoint['state'] =>
  p.kind === 'fail' ? 'failed' : p.kind === 'missed' ? 'missed' : p.late ? 'late' : 'ontime'

/** `token` is the decrypted ping token (see revealToken). */
export const toAdminCheck = (r: CheckRow, token: string, recent: PingRow[], now: number): AdminCheck => ({
  id: r.id,
  token,
  publicId: r.public_id,
  name: r.name,
  description: r.description,
  schedule: scheduleOf(r),
  graceSeconds: r.grace_seconds,
  webhookUrl: r.webhook_url,
  slowdownSeconds: r.slowdown_seconds,
  slowMultiplier: r.slow_multiplier ?? null,
  paused: !!r.paused,
  // Computed live, so "late" shows up between cron ticks too.
  status: evaluate(stateOf(r), now),
  scheduleText: describeSchedule(scheduleOf(r)),
  lastPingAt: r.last_ping_at,
  lastPingKind: r.last_ping_kind,
  startedAt: r.started_at == null ? r.correlated_started_at : r.correlated_started_at == null ? r.started_at : Math.min(r.started_at, r.correlated_started_at),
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
  runId: p.run_id,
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

/** Finds a check by its ping token (via the HMAC lookup column; legacy plaintext rows are converted on the spot). */
export async function getCheckByToken(db: D1Database, keys: TokenKeys, token: string): Promise<CheckRow | null> {
  const row = await db.prepare('SELECT * FROM checks WHERE token_hash = ?').bind(await hashToken(keys, token)).first<CheckRow>()
  if (row) return row
  // Transition: a row from before migration 0002 that nothing has converted yet.
  const legacy = await db.prepare('SELECT * FROM checks WHERE token = ? AND token_hash IS NULL').bind(token).first<CheckRow>()
  if (legacy) await sealLegacyToken(db, keys, legacy)
  return legacy
}

/** Plaintext ping token for the admin UI; '' if it can't be decrypted (the token secret changed). */
export async function revealToken(keys: TokenKeys, r: Pick<CheckRow, 'token' | 'token_hash' | 'token_enc'>): Promise<string> {
  if (r.token_enc) return (await decryptToken(keys, r.token_enc)) ?? ''
  return r.token_hash ? '' : r.token // legacy row, not converted yet
}

async function sealLegacyToken(db: D1Database, keys: TokenKeys, r: Pick<CheckRow, 'id' | 'token'>): Promise<void> {
  const t = await sealToken(keys, r.token)
  await db
    .prepare('UPDATE checks SET token_hash = ?, token_enc = ?, token = ? WHERE id = ? AND token = ? AND token_hash IS NULL')
    .bind(t.hash, t.enc, t.placeholder, r.id, r.token)
    .run()
}

/** Converts any plaintext tokens left from before migration 0002. Returns how many rows it found. */
export async function migrateLegacyTokens(db: D1Database, keys: TokenKeys): Promise<number> {
  const { results } = await db.prepare('SELECT id, token FROM checks WHERE token_hash IS NULL').all<Pick<CheckRow, 'id' | 'token'>>()
  for (const r of results) await sealLegacyToken(db, keys, r)
  return results.length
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

/** Inserts a check with a fresh ping token; returns its id and the plaintext token (never stored). */
export async function insertCheck(db: D1Database, keys: TokenKeys, c: CheckInput, now: number): Promise<{ id: number; token: string }> {
  const [kind, period, cron, tz] = scheduleCols(c.schedule)
  const token = newToken()
  const t = await sealToken(keys, token)
  // Named only when it's used, so checks can still be saved before migration 0004 is applied.
  const slow = c.slowMultiplier == null ? [] : [c.slowMultiplier]
  const row = await db
    .prepare(
      `INSERT INTO checks (token, token_hash, token_enc, public_id, name, description, schedule_kind, period_seconds, cron_expr, timezone,
         grace_seconds, webhook_url, slowdown_seconds, status, last_change_at, created_at, updated_at${slow.length ? ', slow_multiplier' : ''})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?${slow.length ? ', ?' : ''}) RETURNING id`,
    )
    .bind(t.placeholder, t.hash, t.enc, newPublicId(), c.name, c.description, kind, period, cron, tz, c.graceSeconds, c.webhookUrl, c.slowdownSeconds ?? null, now, now, now, ...slow)
    .first<{ id: number }>()
  return { id: row!.id, token }
}

/** Saves edits; the next expected ping is recomputed from the last ping under the new schedule. */
export async function updateCheck(db: D1Database, id: number, c: CheckInput, nextDueAt: number | null, now: number): Promise<void> {
  const [kind, period, cron, tz] = scheduleCols(c.schedule)
  const slow = c.slowMultiplier === undefined ? [] : [c.slowMultiplier]
  await db
    .prepare(
      `UPDATE checks SET name = ?, description = ?, schedule_kind = ?, period_seconds = ?, cron_expr = ?, timezone = ?,
         grace_seconds = ?, webhook_url = ?, slowdown_seconds = CASE WHEN ? THEN ? ELSE slowdown_seconds END,${slow.length ? ' slow_multiplier = ?,' : ''}
         next_due_at = ?, updated_at = ?, ping_revision = ping_revision + 1
       WHERE id = ?`,
    )
    .bind(c.name, c.description, kind, period, cron, tz, c.graceSeconds, c.webhookUrl, c.slowdownSeconds === undefined ? 0 : 1, c.slowdownSeconds ?? null, ...slow, nextDueAt, now, id)
    .run()
}

/** Pausing silences the check; resuming starts over as "new" so it can't go down before its next ping. */
export async function setPaused(db: D1Database, id: number, paused: boolean, now: number): Promise<void> {
  const state = db.prepare(
      paused
        ? `UPDATE checks SET paused = 1, status = 'paused', last_change_at = ?, updated_at = ?, ping_revision = ping_revision + 1 WHERE id = ?`
        : `UPDATE checks SET paused = 0, status = 'new', last_ping_at = NULL, last_ping_kind = NULL, started_at = NULL,
             correlated_started_at = NULL, next_due_at = NULL, last_alert_state = NULL, last_change_at = ?, updated_at = ?, ping_revision = ping_revision + 1 WHERE id = ?`,
    )
    .bind(now, now, id)
  if (paused) await state.run()
  else await db.batch([db.prepare('DELETE FROM runs WHERE check_id = ? AND finished_at IS NULL').bind(id), state])
}

export async function rotateToken(db: D1Database, keys: TokenKeys, id: number, now: number): Promise<string> {
  const token = newToken()
  const t = await sealToken(keys, token)
  await db
    .prepare('UPDATE checks SET token = ?, token_hash = ?, token_enc = ?, updated_at = ? WHERE id = ?')
    .bind(t.placeholder, t.hash, t.enc, now, id)
    .run()
  return token
}

export async function deleteCheck(db: D1Database, id: number): Promise<void> {
  // D1 enforces foreign keys, but delete children explicitly so it never depends on that.
  await db.batch([
    db.prepare('DELETE FROM pings WHERE check_id = ?').bind(id),
    db.prepare('DELETE FROM runs WHERE check_id = ?').bind(id),
    db.prepare('DELETE FROM checks WHERE id = ?').bind(id),
  ])
}

/** Durations of the latest timed, successful runs that finished before `before`. Reads a bounded slice of idx_pings_check_id. */
export async function recentDurations(db: D1Database, checkId: number, before: number, runs: number, scan: number): Promise<number[]> {
  const { results } = await db
    .prepare(
      `SELECT duration_ms FROM (
         SELECT id, ts, kind, duration_ms FROM pings WHERE check_id = ? ORDER BY id DESC LIMIT ?
       ) WHERE kind = 'success' AND duration_ms IS NOT NULL AND ts < ? ORDER BY id DESC LIMIT ?`,
    )
    .bind(checkId, scan, before, runs)
    .all<{ duration_ms: number }>()
  return results.map((r) => r.duration_ms)
}

/** Retention: drop pings older than 30 days, and anything beyond the newest 500 per check. */
export async function prunePings(db: D1Database, now: number): Promise<void> {
  const cutoff = now - PING_RETENTION_MS
  await db.batch([
    db.prepare('DELETE FROM runs WHERE finished_at < ? OR (finished_at IS NULL AND started_at < ?)').bind(cutoff, cutoff),
    db.prepare(`UPDATE checks SET correlated_started_at = (SELECT min(started_at) FROM runs WHERE check_id = checks.id AND finished_at IS NULL),
      ping_revision = ping_revision + 1 WHERE correlated_started_at < ?`).bind(cutoff),
    db.prepare('DELETE FROM pings WHERE ts < ?').bind(cutoff),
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

// ---- Admin sessions (revocable; the cookie holds a signed session id) -------

export async function createSessionRow(db: D1Database, now: number, ttlMs: number): Promise<string> {
  const id = randomId(18)
  await db.prepare('INSERT INTO sessions (id, created_at, expires_at) VALUES (?, ?, ?)').bind(id, now, now + ttlMs).run()
  return id
}

export async function sessionActive(db: D1Database, id: string, now: number): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 AS ok FROM sessions WHERE id = ? AND expires_at > ?').bind(id, now).first())
}

export async function deleteSession(db: D1Database, id: string): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE id = ?').bind(id).run()
}

/** "Sign out everywhere". */
export async function deleteAllSessions(db: D1Database): Promise<void> {
  await db.prepare('DELETE FROM sessions').run()
}

export async function pruneSessions(db: D1Database, now: number): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run()
}
