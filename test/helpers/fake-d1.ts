// A minimal D1 stand-in on node:sqlite, enough to exercise worker/monitor.ts against the real schema.
import { readFileSync } from 'node:fs'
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

export function fakeD1() {
  const db = new DatabaseSync(':memory:')
  db.exec(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../migrations/0001_init.sql'), 'utf8'))
  return {
    raw: db,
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
