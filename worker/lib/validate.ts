import { MAX_GRACE_S, MIN_GRACE_S, isValidTimezone, scheduleError } from '../../shared/schedule'
import type { CheckInput, Schedule } from '../../shared/types'
import { MAX_MULTIPLIER, MIN_MULTIPLIER } from './slow'

type Result = { value: CheckInput } | { error: string }

/** Validates and normalises the admin form payload. */
export function validateCheck(input: unknown, defaultTimezone = 'Asia/Dhaka'): Result {
  if (!input || typeof input !== 'object') return { error: 'Invalid body' }
  const b = input as Record<string, unknown>

  const name = typeof b.name === 'string' ? b.name.trim() : ''
  if (!name || name.length > 80) return { error: 'Name is required (max 80 characters)' }

  const description = typeof b.description === 'string' && b.description.trim() ? b.description.trim() : null
  if (description && description.length > 500) return { error: 'Description is too long (max 500)' }

  const s = (b.schedule && typeof b.schedule === 'object' ? b.schedule : {}) as Record<string, unknown>
  let schedule: Schedule
  if (s.kind === 'cron') {
    const cronExpr = typeof s.cronExpr === 'string' ? s.cronExpr.trim().replace(/\s+/g, ' ') : ''
    const timezone = typeof s.timezone === 'string' && s.timezone.trim() ? s.timezone.trim() : defaultTimezone
    if (!isValidTimezone(timezone)) return { error: `Unknown time zone "${timezone}"` }
    schedule = { kind: 'cron', cronExpr, timezone }
  } else if (s.kind === 'period') {
    schedule = { kind: 'period', periodSeconds: Number(s.periodSeconds) }
  } else {
    return { error: 'Schedule kind must be "period" or "cron"' }
  }
  const err = scheduleError(schedule)
  if (err) return { error: err }

  const graceSeconds = Number(b.graceSeconds ?? 300)
  if (!Number.isInteger(graceSeconds) || graceSeconds < MIN_GRACE_S || graceSeconds > MAX_GRACE_S) {
    return { error: 'Grace period must be between 1 minute and 7 days' }
  }

  let webhookUrl: string | null = null
  if (typeof b.webhookUrl === 'string' && b.webhookUrl.trim()) {
    try {
      const u = new URL(b.webhookUrl.trim())
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'Webhook URL must start with http:// or https://' }
      if (!isPublicHost(u.hostname)) return { error: 'Webhook URL must point at a public host (no localhost, private or internal addresses)' }
      if (u.username || u.password) return { error: 'Webhook URL must not contain credentials' }
      webhookUrl = u.toString()
    } catch {
      return { error: 'Webhook URL is not valid' }
    }
    if (webhookUrl.length > 500) return { error: 'Webhook URL is too long' }
  }

  const slowdownSeconds = b.slowdownSeconds == null ? null : Number(b.slowdownSeconds)
  if (slowdownSeconds != null && (!Number.isInteger(slowdownSeconds) || slowdownSeconds < 1 || slowdownSeconds > MAX_GRACE_S)) {
    return { error: 'Slowdown threshold must be between 1 second and 7 days' }
  }
  const slowMultiplier = b.slowMultiplier == null ? null : Number(b.slowMultiplier)
  if (slowMultiplier != null && !(slowMultiplier >= MIN_MULTIPLIER && slowMultiplier <= MAX_MULTIPLIER)) {
    return { error: `Slower-than-usual alert must be between ${MIN_MULTIPLIER} and ${MAX_MULTIPLIER} times` }
  }
  return {
    value: {
      name, description, schedule, graceSeconds, webhookUrl,
      ...('slowdownSeconds' in b ? { slowdownSeconds } : {}),
      ...('slowMultiplier' in b ? { slowMultiplier } : {}),
    },
  }
}

/**
 * SSRF guard for per-check webhook URLs: rejects loopback, private, link-local, CGNAT and other
 * non-public literal IPs plus internal-looking host names. (DNS is not resolved here, so a public
 * name that resolves to a private address is not caught; Workers can't reach those anyway.)
 */
export function isPublicHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!h) return false
  if (h === 'localhost' || /\.(localhost|local|internal|intranet|lan|home|corp|localdomain|home\.arpa)$/.test(h)) return false
  if (h.includes(':')) return isPublicIPv6(h)
  // WHATWG URL already normalises decimal/hex/octal IPv4 forms ("2130706433", "0x7f.1") to dotted quads.
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (m) return isPublicIPv4(m.slice(1).map(Number))
  // A bare single-label name ("metadata", "intranet") only resolves inside a private network.
  return h.includes('.')
}

function isPublicIPv4([a, b, c]: number[]): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false // this-net, private, loopback, multicast/reserved
  if (a === 100 && b >= 64 && b <= 127) return false // CGNAT
  if (a === 169 && b === 254) return false // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false // IETF protocol assignments, TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return false // benchmarking
  if (a === 198 && b === 51 && c === 100) return false // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false // TEST-NET-3
  return true
}

function isPublicIPv6(h: string): boolean {
  if (h === '::' || h === '::1') return false
  // IPv4-mapped / -translated (::ffff:a.b.c.d, or the hex form the URL parser produces).
  const mapped = /^::ffff:(?:0:)?(.+)$/.exec(h)
  if (mapped) {
    const v = mapped[1]
    const dotted = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(v)
    if (dotted) return isPublicIPv4(dotted.slice(1).map(Number))
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v)
    if (hex) {
      const hi = parseInt(hex[1], 16)
      const lo = parseInt(hex[2], 16)
      return isPublicIPv4([hi >> 8, hi & 255, lo >> 8, lo & 255])
    }
    return false
  }
  const first = parseInt(h.split(':')[0] || '0', 16)
  if ((first & 0xfe00) === 0xfc00) return false // unique local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return false // link-local fe80::/10
  if ((first & 0xff00) === 0xff00) return false // multicast
  if (first === 0) return false // ::/16 and friends (unspecified, IPv4-compatible, NAT64 well-known is 64:ff9b)
  if (h.startsWith('64:ff9b:')) return false
  return true
}
