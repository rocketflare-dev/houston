// Pure helpers (no Workers runtime imports) so they can be unit tested.

const enc = new TextEncoder()

export function b64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** 32 random bytes, base64url. */
export const randomToken = (): string => b64url(crypto.getRandomValues(new Uint8Array(32)))

export async function sha256Hex(s: string): Promise<string> {
  const buf = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)))
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')
}

export const APP_HOME = '/'

/** Same-origin path only: must start with a single `/` (no `//`, `/\`, schemes). Defaults to the app. */
export function safeReturnTo(v: string | null | undefined): string {
  if (!v || typeof v !== 'string' || v.length > 2000) return APP_HOME
  if (!v.startsWith('/') || v[1] === '/' || v[1] === '\\') return APP_HOME
  if (/[\u0000-\u001f\\]/.test(v)) return APP_HOME
  return v
}

export const isDevMode = (appUrl: string | undefined): boolean =>
  !!appUrl && (appUrl.startsWith('http://localhost') || appUrl.startsWith('http://127.0.0.1'))

/** MAGIC_LINKS_ENABLED: on unless it says "false" (any case). */
export const magicLinksOn = (v: string | undefined): boolean => (v ?? '').trim().toLowerCase() !== 'false'

export const normalizeEmail = (e: string): string => e.trim().toLowerCase()

export const isValidEmail = (e: unknown): e is string =>
  typeof e === 'string' && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim())

const isPrivateHost = (h: string): boolean =>
  /^(10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(h) || h.endsWith('.local')

/**
 * Public origin for links we hand out. In local dev, the request's own origin, so links match whatever port
 * Vite is on (private LAN addresses too). In production always APP_URL.
 */
export function appOrigin(appUrl: string, requestUrl: string): string {
  if (isDevMode(appUrl)) {
    const url = new URL(requestUrl)
    if (isDevMode(url.origin) || (url.protocol === 'http:' && isPrivateHost(url.hostname))) return url.origin
  }
  return appUrl.replace(/\/+$/, '')
}

/**
 * A browser write (not GET/HEAD/OPTIONS) from another origin: refused before any cookie-authenticated route.
 * Defence in depth behind SameSite=Lax. No Origin = not a browser, allowed.
 */
export function crossOriginWrite(method: string, origin: string | null | undefined, requestUrl: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || !origin) return false
  return origin !== new URL(requestUrl).origin
}
