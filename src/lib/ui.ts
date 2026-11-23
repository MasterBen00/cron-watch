import type { CheckStatus, PingKind, StripState } from '../../shared/types'

export const STATUS_LABEL: Record<CheckStatus, string> = {
  new: 'New',
  up: 'Up',
  late: 'Late',
  down: 'Down',
  paused: 'Paused',
}

/** Tailwind classes per status (text colour + matching dot background). */
export const STATUS_TEXT: Record<CheckStatus, string> = {
  new: 'text-cyan',
  up: 'text-ok',
  late: 'text-warn',
  down: 'text-danger',
  paused: 'text-muted',
}
export const STATUS_BG: Record<CheckStatus, string> = {
  new: 'bg-cyan',
  up: 'bg-up',
  late: 'bg-degraded',
  down: 'bg-down',
  paused: 'bg-faint',
}

export const STRIP_BG: Record<StripState, string> = {
  ontime: 'bg-up',
  late: 'bg-degraded',
  failed: 'bg-down',
  missed: 'bg-down/30 ring-1 ring-inset ring-down',
}
export const STRIP_LABEL: Record<StripState, string> = {
  ontime: 'On time',
  late: 'Late',
  failed: 'Failed',
  missed: 'Missed',
}

export const KIND_LABEL: Record<PingKind, string> = {
  success: 'Success',
  start: 'Started',
  fail: 'Failed',
  missed: 'Missed',
}
export const KIND_TEXT: Record<PingKind, string> = {
  success: 'text-ok',
  start: 'text-cyan',
  fail: 'text-danger',
  missed: 'text-danger',
}

const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
export function timeAgo(ts: number | null, now = Date.now()): string {
  if (ts == null) return 'never'
  const s = Math.round((ts - now) / 1000)
  if (Math.abs(s) < 45) return s > 0 ? 'in a moment' : 'just now'
  const m = Math.round(s / 60)
  if (Math.abs(m) < 60) return rtf.format(m, 'minute')
  const h = Math.round(m / 60)
  if (Math.abs(h) < 24) return rtf.format(h, 'hour')
  return rtf.format(Math.round(h / 24), 'day')
}

export function formatDateTime(ts: number, withSeconds = false): string {
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
  }).format(ts)
}

export function formatDurationMs(ms: number | null): string {
  if (ms == null) return '—'
  if (ms < 1000) return `${ms} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  const s = Math.round(ms / 1000)
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
