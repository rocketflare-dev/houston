// The user code of a CLI sign-in (`XXXX-XXXX`, 20 consonants): made by the Worker, typed into the /cli page.

/** No vowels (no words), no look-alikes: 20^8 codes. */
export const CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ'

/** What a person typed or pasted (any case, with or without the dash, spaces) as stored, or null. */
export function normalizeCode(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 20) return null
  const s = v.toUpperCase().replace(/[^A-Z]/g, '')
  if (s.length !== 8 || [...s].some((ch) => !CODE_ALPHABET.includes(ch))) return null
  return `${s.slice(0, 4)}-${s.slice(4)}`
}

/** "12 s ago", "3 min ago": how long ago a login was started, from its age in seconds. */
export const startedAgo = (ageS: number): string => (ageS < 60 ? `${Math.max(0, Math.round(ageS))} s ago` : `${Math.floor(ageS / 60)} min ago`)
