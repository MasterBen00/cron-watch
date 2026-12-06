import { describe, expect, it } from 'vitest'
import { crontabFor, describeSchedule, nextExpected, scheduleError, upcoming } from '../shared/schedule'
import { buildSnippets } from '../src/lib/snippets'
import { validateCheck } from '../worker/lib/validate'

const MIN = 60_000
const iso = (s: string) => Date.parse(s)

describe('period schedules', () => {
  it('expects the next ping one period after the last one', () => {
    expect(nextExpected({ kind: 'period', periodSeconds: 900 }, 0)).toBe(15 * MIN)
  })
  it('describes and maps periods to crontab lines', () => {
    expect(describeSchedule({ kind: 'period', periodSeconds: 900 })).toBe('Every 15 minutes')
    expect(describeSchedule({ kind: 'period', periodSeconds: 3600 })).toBe('Every hour')
    expect(describeSchedule({ kind: 'period', periodSeconds: 5400 })).toBe('Every 1 hour 30 minutes')
    expect(crontabFor({ kind: 'period', periodSeconds: 900 })).toBe('*/15 * * * *')
    expect(crontabFor({ kind: 'period', periodSeconds: 6 * 3600 })).toBe('0 */6 * * *')
    expect(crontabFor({ kind: 'period', periodSeconds: 86_400 })).toBe('0 0 * * *')
  })
  it('shows setup guidance instead of a cron expression that changes the interval', () => {
    for (const periodSeconds of [61, 90, 7 * 60, 90 * 60]) {
      const schedule = { kind: 'period' as const, periodSeconds }
      expect(crontabFor(schedule)).toBeNull()
      const snippet = buildSnippets('https://cron.example.test/ping/test', schedule).find(({ id }) => id === 'crontab')
      expect(snippet?.code).toContain('Use an interval scheduler')
      expect(snippet?.code).not.toContain('/path/to/job.sh')
    }
  })
  it('rejects periods out of range', () => {
    expect(scheduleError({ kind: 'period', periodSeconds: 30 })).toMatch(/between/)
    expect(scheduleError({ kind: 'period', periodSeconds: 90.5 })).toMatch(/between/)
    expect(scheduleError({ kind: 'period', periodSeconds: 60 })).toBeNull()
  })
})

describe('cron schedules', () => {
  const dhaka3am = { kind: 'cron' as const, cronExpr: '0 3 * * *', timezone: 'Asia/Dhaka' }

  it('computes the next fire time in the schedule time zone (Dhaka = UTC+6)', () => {
    // 03:00 Dhaka = 21:00 UTC the previous day.
    expect(nextExpected(dhaka3am, iso('2026-11-23T12:00:00Z'))).toBe(iso('2026-11-23T21:00:00Z'))
    // A ping right after the run expects the next day's run.
    expect(nextExpected(dhaka3am, iso('2026-11-23T21:00:05Z'))).toBe(iso('2026-11-24T21:00:00Z'))
  })
  it('follows DST in zones that have it', () => {
    const ny = { kind: 'cron' as const, cronExpr: '30 9 * * 1-5', timezone: 'America/New_York' }
    // Friday 2026-03-06 09:30 EST (UTC-5) → Monday 2026-03-09 09:30 EDT (UTC-4).
    expect(nextExpected(ny, iso('2026-03-06T15:00:00Z'))).toBe(iso('2026-03-09T13:30:00Z'))
  })
  it('lists upcoming runs', () => {
    const every15 = { kind: 'cron' as const, cronExpr: '*/15 * * * *', timezone: 'UTC' }
    expect(upcoming(every15, iso('2026-01-01T00:07:00Z'), 3)).toEqual([
      iso('2026-01-01T00:15:00Z'),
      iso('2026-01-01T00:30:00Z'),
      iso('2026-01-01T00:45:00Z'),
    ])
  })
  it('describes cron expressions in English', () => {
    expect(describeSchedule(dhaka3am)).toBe('At 03:00 (Asia/Dhaka)')
    expect(describeSchedule({ kind: 'cron', cronExpr: '*/5 * * * *', timezone: 'UTC' })).toBe('Every 5 minutes (UTC)')
  })
  it('validates expressions and time zones', () => {
    expect(scheduleError(dhaka3am)).toBeNull()
    expect(scheduleError({ ...dhaka3am, cronExpr: '0 3 * *' })).toMatch(/5 fields/)
    expect(scheduleError({ ...dhaka3am, cronExpr: '0 0 3 * * *' })).toMatch(/5 fields/)
    expect(scheduleError({ ...dhaka3am, cronExpr: '61 3 * * *' })).toMatch(/Invalid cron/)
    expect(scheduleError({ ...dhaka3am, timezone: 'Mars/Olympus' })).toMatch(/time zone/)
    expect(scheduleError({ ...dhaka3am, cronExpr: '@daily' })).toBeNull()
  })
})

describe('validateCheck', () => {
  it('defaults the time zone and normalises whitespace', () => {
    const r = validateCheck({ name: ' Backup ', schedule: { kind: 'cron', cronExpr: '0  3 * * *' }, graceSeconds: 600 })
    expect(r).toEqual({
      value: {
        name: 'Backup',
        description: null,
        schedule: { kind: 'cron', cronExpr: '0 3 * * *', timezone: 'Asia/Dhaka' },
        graceSeconds: 600,
        webhookUrl: null,
      },
    })
  })
  it('rejects bad input', () => {
    expect(validateCheck({ name: '', schedule: { kind: 'period', periodSeconds: 60 } })).toHaveProperty('error')
    expect(validateCheck({ name: 'x', schedule: { kind: 'weekly' } })).toHaveProperty('error')
    expect(validateCheck({ name: 'x', schedule: { kind: 'period', periodSeconds: 60 }, graceSeconds: 5 })).toHaveProperty('error')
    expect(validateCheck({ name: 'x', schedule: { kind: 'period', periodSeconds: 60 }, webhookUrl: 'ftp://x' })).toHaveProperty('error')
  })
  it('blocks webhook URLs that point at internal or private addresses (SSRF)', () => {
    const hook = (webhookUrl: string) => validateCheck({ name: 'x', schedule: { kind: 'period', periodSeconds: 60 }, webhookUrl })
    for (const bad of [
      'http://localhost:8080/x',
      'http://127.0.0.1/x',
      'http://2130706433/x', // 127.0.0.1 in decimal
      'http://0x7f.1/x',
      'http://10.1.2.3/x',
      'http://172.20.0.1/x',
      'http://192.168.1.10/x',
      'http://169.254.169.254/latest/meta-data',
      'http://100.64.0.1/x',
      'http://0.0.0.0/x',
      'http://[::1]/x',
      'http://[::ffff:127.0.0.1]/x',
      'http://[fd00::1]/x',
      'http://[fe80::1]/x',
      'http://metadata/x',
      'http://db.internal/x',
      'http://printer.local/x',
      'https://user:pass@hooks.example.com/x',
    ]) {
      expect(hook(bad), bad).toHaveProperty('error')
    }
    for (const good of ['https://discord.com/api/webhooks/1/abc', 'https://8.8.8.8/hook', 'https://[2606:4700::1111]/x']) {
      expect(hook(good), good).toHaveProperty('value')
    }
  })
})
