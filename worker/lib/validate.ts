import { MAX_GRACE_S, MIN_GRACE_S, isValidTimezone, scheduleError } from '../../shared/schedule'
import type { CheckInput, Schedule } from '../../shared/types'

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
      webhookUrl = u.toString()
    } catch {
      return { error: 'Webhook URL is not valid' }
    }
    if (webhookUrl.length > 500) return { error: 'Webhook URL is too long' }
  }

  return { value: { name, description, schedule, graceSeconds, webhookUrl } }
}
