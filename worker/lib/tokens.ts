// Ping tokens at rest: the DB keeps an HMAC of each token (for lookups) and an AES-GCM ciphertext
// (so the admin UI can show the ping URL), never the token itself. Both keys are derived with HKDF
// from TOKEN_SECRET, falling back to SESSION_SECRET, under separate labels, so neither is the
// session-signing key. Changing that secret breaks every stored token (see README).

const enc = new TextEncoder()

function b64url(buf: ArrayBuffer | Uint8Array): string {
  let s = ''
  for (const b of buf instanceof Uint8Array ? buf : new Uint8Array(buf)) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export interface TokenKeys {
  hash: CryptoKey
  enc: CryptoKey
}

const SALT = enc.encode('cron-watch/ping-token')
const cache = new Map<string, Promise<TokenKeys>>()

export const tokenSecret = (env: { TOKEN_SECRET?: string; SESSION_SECRET: string }) => env.TOKEN_SECRET || env.SESSION_SECRET

/** Derives (and caches per isolate) the lookup and encryption keys from a secret. */
export function tokenKeys(secret: string): Promise<TokenKeys> {
  let keys = cache.get(secret)
  if (!keys) {
    keys = (async () => {
      const ikm = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey'])
      const hkdf = (label: string) => ({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info: enc.encode(label) })
      const [hash, aes] = await Promise.all([
        crypto.subtle.deriveKey(hkdf('lookup-hmac/v1'), ikm, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']),
        crypto.subtle.deriveKey(hkdf('display-aes-gcm/v1'), ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
      ])
      return { hash, enc: aes }
    })()
    cache.set(secret, keys)
  }
  return keys
}

/** Lookup value for a token: base64url HMAC-SHA256. */
export async function hashToken(keys: TokenKeys, token: string): Promise<string> {
  return b64url(await crypto.subtle.sign('HMAC', keys.hash, enc.encode(token)))
}

/** "v1.<iv>.<ciphertext>", random 96-bit IV per call. */
export async function encryptToken(keys: TokenKeys, token: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, keys.enc, enc.encode(token))
  return `v1.${b64url(iv)}.${b64url(ct)}`
}

/** The plaintext token, or null if the value is malformed or was encrypted under another secret. */
export async function decryptToken(keys: TokenKeys, value: string): Promise<string | null> {
  const [v, iv, ct] = value.split('.')
  if (v !== 'v1' || !iv || !ct) return null
  try {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(iv) }, keys.enc, fromB64url(ct))
    return new TextDecoder().decode(pt)
  } catch {
    return null
  }
}

/** Columns to store for a token: lookup hash, ciphertext, and the non-secret legacy placeholder. */
export async function sealToken(keys: TokenKeys, token: string) {
  const hash = await hashToken(keys, token)
  return { hash, enc: await encryptToken(keys, token), placeholder: `h:${hash}` }
}
