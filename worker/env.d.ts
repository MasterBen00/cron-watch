// Optional secrets (not in wrangler.jsonc, so `wrangler types` cannot see them).
interface Env {
  TELEGRAM_BOT_TOKEN?: string
  TELEGRAM_CHAT_ID?: string
  ALERT_WEBHOOK_URL?: string
  /** Key material for ping tokens at rest; falls back to SESSION_SECRET. */
  TOKEN_SECRET?: string
}
