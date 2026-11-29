// Google sign-in (OpenID Connect, authorization code with PKCE): the config, the signed flow cookie, the auth URL, the
// code exchange and the ID token checks. No Workers runtime imports, so it can be unit tested.
import { b64url, normalizeEmail, randomToken, safeReturnTo } from './auth-utils'

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs'
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com']
/** How long a started sign-in may take at Google before the callback is refused. */
export const FLOW_TTL = 10 * 60 * 1000
/** Clock skew allowed on `exp`. */
const LEEWAY = 30 * 1000

export type GoogleConfig = { clientId: string; clientSecret: string; domains: string[] }

/** `GOOGLE_ALLOWED_DOMAINS`: comma-separated, lowercased, blanks dropped. */
export const parseDomains = (v: string | undefined): string[] =>
  (v ?? '')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean)

/** Null (Google sign-in off) unless the client id, the secret and at least one allowed domain are all set. */
export function googleConfig(env: { GOOGLE_CLIENT_ID?: string; GOOGLE_CLIENT_SECRET?: string; GOOGLE_ALLOWED_DOMAINS?: string }): GoogleConfig | null {
  const clientId = env.GOOGLE_CLIENT_ID?.trim()
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim()
  const domains = parseDomains(env.GOOGLE_ALLOWED_DOMAINS)
  return clientId && clientSecret && domains.length ? { clientId, clientSecret, domains } : null
}

// --- the flow cookie: what the callback must match, HMAC-signed so it can't be made up or edited ---

export type Flow = { state: string; nonce: string; verifier: string; returnTo: string; expiresAt: number }

export const newFlow = (returnTo: string | null | undefined, now = Date.now()): Flow => ({
  state: randomToken(),
  nonce: randomToken(),
  verifier: randomToken(), // 43 chars, inside PKCE's 43–128
  returnTo: safeReturnTo(returnTo),
  expiresAt: now + FLOW_TTL,
})

const enc = new TextEncoder()
const dec = new TextDecoder()

function unb64url(s: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4))
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0))
}

const hmacKey = (secret: string) =>
  crypto.subtle.importKey('raw', enc.encode('houston google flow\0' + secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])

/** `payload.signature`, both base64url. */
export async function sealFlow(flow: Flow, secret: string): Promise<string> {
  const payload = b64url(enc.encode(JSON.stringify(flow)))
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(payload)))
  return `${payload}.${b64url(sig)}`
}

/** The flow, if the cookie is ours (signature checks out) and hasn't expired; null otherwise. */
export async function openFlow(value: string | undefined, secret: string, now = Date.now()): Promise<Flow | null> {
  if (!value || value.length > 2000) return null
  const [payload, sig, extra] = value.split('.')
  const sigBytes = sig ? unb64url(sig) : null
  if (!payload || !sigBytes || extra !== undefined) return null
  if (!(await crypto.subtle.verify('HMAC', await hmacKey(secret), sigBytes, enc.encode(payload)))) return null
  try {
    const f = JSON.parse(dec.decode(unb64url(payload)!)) as Flow
    if (typeof f.state !== 'string' || typeof f.nonce !== 'string' || typeof f.verifier !== 'string' || typeof f.expiresAt !== 'number') return null
    if (f.expiresAt <= now) return null
    return { ...f, returnTo: safeReturnTo(f.returnTo) }
  } catch {
    return null
  }
}

/** PKCE S256: base64url(SHA-256(verifier)). */
export const codeChallenge = async (verifier: string) => b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(verifier))))

/** Google's consent page. `hd` is only a hint for the account chooser (one domain, or `*` for any Workspace one). */
export async function authUrl(cfg: GoogleConfig, flow: Flow, redirectUri: string): Promise<string> {
  const q = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email',
    state: flow.state,
    nonce: flow.nonce,
    code_challenge: await codeChallenge(flow.verifier),
    code_challenge_method: 'S256',
    hd: cfg.domains.length === 1 ? cfg.domains[0] : '*',
    prompt: 'select_account',
  })
  return `${GOOGLE_AUTH_URL}?${q}`
}

/** The code for an ID token, server to server with the client secret and the PKCE verifier. Null if Google refuses. */
export async function exchangeCode(cfg: GoogleConfig, code: string, verifier: string, redirectUri: string): Promise<string | null> {
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: redirectUri,
    }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) return null
  const body = (await res.json().catch(() => null)) as { id_token?: unknown } | null
  return typeof body?.id_token === 'string' ? body.id_token : null
}

// --- Google's signing keys, cached per isolate for as long as Google's Cache-Control says ---

type Jwk = JsonWebKey & { kid?: string }
let jwks: { keys: Map<string, CryptoKey>; expiresAt: number; fetchedAt: number } | null = null
/** An unknown `kid` refetches the keys (Google rotates them), but no more often than this. */
const REFETCH_AFTER = 60 * 1000

/** Test hook: forget the cached keys. */
export const clearJwksCache = () => void (jwks = null)

async function loadJwks(now: number) {
  const res = await fetch(GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`jwks ${res.status}`)
  const body = (await res.json()) as { keys?: Jwk[] }
  const keys = new Map<string, CryptoKey>()
  for (const k of body.keys ?? []) {
    if (k.kty !== 'RSA' || !k.kid || (k.alg && k.alg !== 'RS256') || (k.use && k.use !== 'sig')) continue
    const jwk: JsonWebKey = { kty: 'RSA', n: k.n, e: k.e, alg: 'RS256', ext: true }
    keys.set(k.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']))
  }
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1] ?? 3600)
  jwks = { keys, fetchedAt: now, expiresAt: now + Math.min(Math.max(maxAge, 60), 86400) * 1000 }
}

async function signingKey(kid: string, now: number): Promise<CryptoKey | null> {
  if (!jwks || jwks.expiresAt <= now || (!jwks.keys.has(kid) && jwks.fetchedAt <= now - REFETCH_AFTER)) await loadJwks(now)
  return jwks!.keys.get(kid) ?? null
}

// --- the ID token ---

export type Claims = { iss?: unknown; aud?: unknown; azp?: unknown; exp?: unknown; nonce?: unknown; email?: unknown; email_verified?: unknown; hd?: unknown }
export type TokenError = 'malformed' | 'bad_signature' | 'bad_issuer' | 'bad_audience' | 'expired' | 'bad_nonce'

/** Checks the signature against Google's keys (RS256 only), then `iss`, `aud`, `exp` and `nonce`. */
export async function verifyIdToken(token: string, opts: { clientId: string; nonce: string; now?: number }): Promise<Claims | TokenError> {
  const now = opts.now ?? Date.now()
  const parts = token.split('.')
  if (parts.length !== 3) return 'malformed'
  let header: { alg?: unknown; kid?: unknown }
  let claims: Claims
  const sig = unb64url(parts[2])
  try {
    header = JSON.parse(dec.decode(unb64url(parts[0])!))
    claims = JSON.parse(dec.decode(unb64url(parts[1])!))
  } catch {
    return 'malformed'
  }
  if (!sig || !claims || typeof claims !== 'object') return 'malformed'
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') return 'bad_signature'
  const key = await signingKey(header.kid, now)
  if (!key || !(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, enc.encode(`${parts[0]}.${parts[1]}`)))) return 'bad_signature'
  if (!ISSUERS.includes(claims.iss as string)) return 'bad_issuer'
  const aud = claims.aud
  if (!(aud === opts.clientId || (Array.isArray(aud) && aud.includes(opts.clientId) && claims.azp === opts.clientId))) return 'bad_audience'
  if (typeof claims.exp !== 'number' || claims.exp * 1000 + LEEWAY <= now) return 'expired'
  if (claims.nonce !== opts.nonce) return 'bad_nonce'
  return claims
}

/**
 * The account's address if Google says it is verified and it belongs to an allowed domain, by both the `hd` claim
 * (the Workspace domain; consumer accounts have none) and the address itself. Null otherwise.
 */
export function allowedEmail(claims: Claims, domains: string[]): string | null {
  if (claims.email_verified !== true && claims.email_verified !== 'true') return null
  if (typeof claims.email !== 'string' || typeof claims.hd !== 'string') return null
  const email = normalizeEmail(claims.email)
  const at = email.lastIndexOf('@')
  if (at < 1) return null
  return domains.includes(email.slice(at + 1)) && domains.includes(claims.hd.toLowerCase()) ? email : null
}
