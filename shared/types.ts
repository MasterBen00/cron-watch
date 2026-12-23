// Types shared by the Worker (API) and the Vue frontend.

export type CheckStatus = 'new' | 'up' | 'late' | 'down' | 'paused'
export type PingKind = 'success' | 'start' | 'fail' | 'missed'
/** How one event looks on the strip of recent pings. */
export type StripState = 'ontime' | 'late' | 'failed' | 'missed'

export type Schedule =
  | { kind: 'period'; periodSeconds: number }
  | { kind: 'cron'; cronExpr: string; timezone: string }

/** Editable check fields (admin form). */
export interface CheckInput {
  name: string
  description: string | null
  schedule: Schedule
  graceSeconds: number
  webhookUrl: string | null
  slowdownSeconds?: number | null
  /** Alert when a run takes this many times its usual duration; null = off. */
  slowMultiplier?: number | null
}

export interface StripPoint {
  ts: number
  state: StripState
  exitCode: number | null
}

export interface AdminCheck extends CheckInput {
  id: number
  token: string
  publicId: string
  paused: boolean
  status: CheckStatus
  scheduleText: string
  lastPingAt: number | null
  lastPingKind: 'success' | 'fail' | null
  startedAt: number | null
  lastDurationMs: number | null
  nextDueAt: number | null
  lastChangeAt: number | null
  createdAt: number
  /** Oldest first. */
  recent: StripPoint[]
}

export interface PingEntry {
  id: number
  ts: number
  kind: PingKind
  late: boolean
  exitCode: number | null
  durationMs: number | null
  body: string | null
  method: string | null
  sourceIp: string | null
  userAgent: string | null
  runId: string | null
}

export type TimedRun = Pick<PingEntry, 'id' | 'runId' | 'ts' | 'kind'> & { durationMs: number }
