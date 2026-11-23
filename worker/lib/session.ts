// Admin sessions: cookie value = "<sessionId>.<base64url HMAC-SHA256(sessionId)>". The id names a row in
// the `sessions` table (see worker/db.ts), so a session can be revoked server-side; the signature means a
// leaked DB alone can't be turned into a valid cookie.

const enc = new TextEncoder()

function b64url(buf: ArrayBuffer): string {
  let s = ''
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function hmac(secret: string, data: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return crypto.subtle.sign('HMAC', key, enc.encode(data))
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a)
  const y = enc.encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
  return diff === 0
}

/** Compares a password without leaking length or content through timing (both sides hashed first). */
export async function checkPassword(given: string, expected: string, secret: string): Promise<boolean> {
  const [a, b] = await Promise.all([hmac(secret, given), hmac(secret, expected)])
  return safeEqual(b64url(a), b64url(b))
}

/** Cookie value for a session id. */
export async function signSessionId(secret: string, id: string): Promise<string> {
  return `${id}.${b64url(await hmac(secret, `session:${id}`))}`
}

/** The session id from a cookie value if its signature is valid, else null. Still check the DB row. */
export async function readSessionId(cookie: string | undefined, secret: string): Promise<string | null> {
  if (!cookie) return null
  const [id, sig, extra] = cookie.split('.')
  if (!id || !sig || extra !== undefined || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) return null
  return safeEqual(sig, b64url(await hmac(secret, `session:${id}`))) ? id : null
}
