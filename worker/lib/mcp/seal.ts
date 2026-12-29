// Seals a refresh token's successor under the spent token itself. A client whose refresh worked but whose answer was
// lost retries with the token it still holds; for a few seconds it gets the same pair again (oauth.ts). Only hashes are
// stored, so the pair is kept encrypted (AES-256-GCM) with a key derived (HKDF) from the spent token, which the
// database never holds: only someone presenting that token can open it.
import { b64url } from '../auth-utils'

const enc = new TextEncoder()
const SALT = enc.encode('houston-mcp-successor-v1')
const INFO = enc.encode('seal')

async function keyFrom(secret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info: INFO }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

/** `<iv>.<ciphertext>`, base64url. Never the same twice, so a sealed value also names the refresh that wrote it. */
export async function seal(secret: string, payload: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyFrom(secret), enc.encode(JSON.stringify(payload)))
  return `${b64url(iv)}.${b64url(new Uint8Array(ct))}`
}

/** The payload, or null when it wasn't sealed under `secret` or is malformed. */
export async function unseal<T>(secret: string, sealed: string): Promise<T | null> {
  const [iv, ct] = sealed.split('.')
  if (!iv || !ct) return null
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(iv) }, await keyFrom(secret), fromB64url(ct))
    return JSON.parse(new TextDecoder().decode(plain)) as T
  } catch {
    return null
  }
}
