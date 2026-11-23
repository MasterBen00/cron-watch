// A minimal D1 stand-in on node:sqlite, enough to exercise worker/monitor.ts against the real schema.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

class FakeStatement {
  constructor(
    private readonly db: DatabaseSync,
    readonly sql: string,
    private readonly args: SQLInputValue[] = [],
  ) {}
  bind(...args: unknown[]) {
    return new FakeStatement(this.db, this.sql, args as SQLInputValue[])
  }
  async all() {
    return { results: this.db.prepare(this.sql).all(...this.args).map((r) => ({ ...r })) }
  }
  async first() {
    const r = this.db.prepare(this.sql).get(...this.args)
    return r ? { ...r } : null
  }
  async run() {
    return { meta: { changes: Number(this.db.prepare(this.sql).run(...this.args).changes) } }
  }
  runSync() {
    return { meta: { changes: Number(this.db.prepare(this.sql).run(...this.args).changes) } }
  }
}

/** In-memory D1 with every migration applied (or only those up to and including `upTo`). */
export function fakeD1(upTo?: string) {
  const db = new DatabaseSync(':memory:')
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../../migrations')
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
  for (const f of upTo ? files.filter((f) => f <= upTo) : files) db.exec(readFileSync(resolve(dir, f), 'utf8'))
  return {
    raw: db,
    /** Applies the migrations after `from`, like a later `wrangler d1 migrations apply`. */
    migrateRest(from: string) {
      for (const f of files.filter((f) => f > from)) db.exec(readFileSync(resolve(dir, f), 'utf8'))
    },
    prepare: (sql: string) => new FakeStatement(db, sql),
    async batch(stmts: FakeStatement[]) {
      db.exec('BEGIN')
      try {
        const out = stmts.map((s) => s.runSync())
        db.exec('COMMIT')
        return out
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },
  }
}
