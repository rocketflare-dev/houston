// API shapes shared by the Worker and the SPA.

export type User = { id: string; email: string; isAdmin: boolean }

export type AdminUser = User & { disabledAt: number | null; createdAt: number; lastSeenAt: number | null }

/** What every signed-in user may know about a project (the switcher). */
export type ProjectRef = { id: string; name: string; slug: string }
/** Whose a row is, where a list can cover several projects. */
export type ProjectName = Pick<ProjectRef, 'slug' | 'name'>

export type Project = { id: string; name: string; slug: string; createdAt: number }

export type ApiKey = {
  id: string
  projectId: string
  name: string
  prefix: string
  createdAt: number
  lastUsedAt: number | null
  revokedAt: number | null
}

/** Only returned when a key is created: the raw key is never stored. */
export type NewApiKey = ApiKey & { key: string }

/** A command-line sign-in (`houston login`). The raw `hsc_` token is only in the poll that collects it. */
export type CliToken = {
  id: string
  name: string
  prefix: string
  createdAt: number
  lastUsedAt: number | null
  expiresAt: number
  revokedAt: number | null
}
