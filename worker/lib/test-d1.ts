// Test-only: node:sqlite behind a minimal D1 shim, with the real migrations applied.
export type Sqlite = {
  exec(sql: string): void
  prepare(sql: string): { get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[]; run(...a: unknown[]): { changes: number | bigint } }
}
// dynamic so the worker tsconfig (no node types) still typechecks this file
const nodeMod = (m: string) => import(m)
const { DatabaseSync } = (await nodeMod('node:sqlite')) as { DatabaseSync: new (p: string) => Sqlite }
const fs = (await nodeMod('node:fs')) as { readdirSync(p: string): string[]; readFileSync(p: string, e: 'utf8'): string }
const MIG = new URL('../../migrations/', (import.meta as unknown as { url: string }).url).pathname

const files = () => fs.readdirSync(MIG).filter((f) => f.endsWith('.sql')).sort()

/** `before`: only the migrations before this one (`0018`). */
export function migratedDb(before = '~'): Sqlite {
  const db = new DatabaseSync(':memory:')
  for (const f of files()) if (f < before) db.exec(fs.readFileSync(MIG + f, 'utf8'))
  return db
}

export const migrate = (db: Sqlite, number: string) => db.exec(fs.readFileSync(MIG + files().find((f) => f.startsWith(number))!, 'utf8'))

export function d1(db: Sqlite) {
  const stmt = (sql: string, args: unknown[] = []) => ({
    sql,
    args,
    bind: (...a: unknown[]) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  })
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: ReturnType<typeof stmt>[]) => {
      if (!list.length) throw new Error('D1_ERROR: No SQL statements detected.') // as D1 does
      db.exec('BEGIN')
      try {
        const out = []
        for (const s of list) {
          if (/^\s*(SELECT|WITH)\b/i.test(s.sql)) out.push({ results: db.prepare(s.sql).all(...s.args), meta: { changes: 0 } })
          else out.push({ results: [], meta: { changes: Number(db.prepare(s.sql).run(...s.args).changes) } })
        }
        db.exec('COMMIT')
        return out
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },
  }
}
