// Same channel model as `status`: pluggable channels, Telegram + generic (Discord-compatible) webhook,
// configured via secrets, plus an optional per-check webhook URL.
import { formatDuration } from '../../shared/format'
import { isPublicHost } from './validate'

function isSafeWebhookUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password && isPublicHost(u.hostname)
  } catch {
    return false
  }
}

/** One state change worth telling a human about. */
export interface AlertEvent {
  kind: 'down' | 'recovery' | 'slow' | 'test'
  checkName: string
  /** Why it's down ("No ping for 20m (expected every 15 minutes)", "Exit code 2", …). */
  reason: string | null
  /** Excerpt of the failing run's output, if it sent one. */
  log?: string | null
  scheduleText?: string
  lastPingAt?: number | null
  at: number
  /** For recoveries: how long the outage lasted. */
  durationMs?: number | null
  /** Link to the check's history page. */
  link?: string
}

/** A pluggable alert destination. Add a new one by implementing this and listing it in `channelsFromEnv`. */
export interface AlertChannel {
  name: string
  send(event: AlertEvent): Promise<void>
}

export interface AlertEnv {
  TELEGRAM_BOT_TOKEN?: string
  TELEGRAM_CHAT_ID?: string
  ALERT_WEBHOOK_URL?: string
}

const COLOR = { down: 0xfb7185, recovery: 0xa3e635, slow: 0xf59e0b, test: 0x7c6cff }

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function alertTitle(e: AlertEvent): string {
  if (e.kind === 'test') return `🧪 Test alert from ${e.checkName}`
  if (e.kind === 'recovery') return `✅ ${e.checkName} is back up`
  if (e.kind === 'slow') return `⏱ ${e.checkName} ran slowly`
  return `🔴 ${e.checkName} is DOWN`
}

export function detailLines(e: AlertEvent): string[] {
  if (e.kind === 'test') return ['Alerts are configured correctly.']
  const lines: string[] = []
  if (e.kind === 'recovery' && e.durationMs != null) lines.push(`Down for ${formatDuration(e.durationMs)}`)
  if ((e.kind === 'down' || e.kind === 'slow') && e.reason) lines.push(e.reason)
  if (e.scheduleText) lines.push(`Schedule: ${e.scheduleText}`)
  if (e.kind === 'down') {
    lines.push(e.lastPingAt ? `Last ping: ${new Date(e.lastPingAt).toISOString().replace('.000Z', 'Z')}` : 'Never pinged')
  }
  return lines
}

const logExcerpt = (log: string | null | undefined, max = 800) =>
  log ? (log.length > max ? `…${log.slice(-max)}` : log) : null

/** Telegram message body (parse_mode HTML). */
export function formatTelegram(e: AlertEvent): string {
  const parts = [`<b>${escapeHtml(alertTitle(e))}</b>`]
  for (const l of detailLines(e)) parts.push(escapeHtml(l))
  const log = logExcerpt(e.log)
  if (log) parts.push(`<pre>${escapeHtml(log)}</pre>`)
  if (e.link) parts.push(`<a href="${escapeHtml(e.link)}">Open in Cron Watch</a>`)
  return parts.join('\n')
}

/** Discord-compatible webhook JSON (also fine for anything that accepts arbitrary JSON). */
export function formatWebhook(e: AlertEvent) {
  const log = logExcerpt(e.log, 1000)
  return {
    username: 'Cron Watch',
    content: alertTitle(e),
    embeds: [
      {
        title: alertTitle(e),
        url: e.link || undefined,
        description: [...detailLines(e), log ? '```\n' + log.replace(/```/g, "'''") + '\n```' : ''].filter(Boolean).join('\n'),
        color: COLOR[e.kind],
        timestamp: new Date(e.at).toISOString(),
      },
    ],
    // Machine-readable copy for non-Discord receivers.
    cronWatch: { event: e.kind, check: e.checkName, reason: e.reason, at: e.at, lastPingAt: e.lastPingAt ?? null },
  }
}

async function postJson(url: string, body: unknown): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
}

export function telegramChannel(token: string, chatId: string): AlertChannel {
  return {
    name: 'telegram',
    send: (e) =>
      postJson(`https://api.telegram.org/bot${token}/sendMessage`, {
        chat_id: chatId,
        text: formatTelegram(e),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
  }
}

export function webhookChannel(url: string, name = 'webhook'): AlertChannel {
  return { name, send: (e) => postJson(url, formatWebhook(e)) }
}

/** Every global channel whose secrets are set, plus the check's own webhook if it has one. */
export function channelsFor(env: AlertEnv, checkWebhook?: string | null): AlertChannel[] {
  const out: AlertChannel[] = []
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) out.push(telegramChannel(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID))
  if (env.ALERT_WEBHOOK_URL) out.push(webhookChannel(env.ALERT_WEBHOOK_URL))
  // Re-checked at send time so rows saved before the SSRF guard existed can't reach internal hosts.
  if (checkWebhook && isSafeWebhookUrl(checkWebhook)) out.push(webhookChannel(checkWebhook, 'check-webhook'))
  return out
}

/** Sends to all channels; one failing channel doesn't stop the others. Returns per-channel errors. */
export async function dispatch(channels: AlertChannel[], e: AlertEvent): Promise<{ channel: string; error?: string }[]> {
  return Promise.all(
    channels.map(async (c) => {
      try {
        await c.send(e)
        return { channel: c.name }
      } catch (err) {
        console.error(`alert via ${c.name} failed`, err)
        return { channel: c.name, error: err instanceof Error ? err.message : String(err) }
      }
    }),
  )
}
