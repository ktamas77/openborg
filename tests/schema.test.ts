import assert from 'node:assert/strict'
import { test } from 'node:test'
import { db, migrate, schemaVersion } from '../apps/control/db.ts'

// Records the statements migrate() sends to a database that has already applied the given schema versions.
async function migrateWith(applied: number[]) {
  const statements: { text: string, values?: unknown[] }[] = []
  const client = {
    query: async (text: string, values?: unknown[]) => {
      statements.push({ text, values })
      if (text.startsWith('SELECT version FROM schema_migrations')) {
        const rows = applied.filter(version => version === values?.[0]).map(version => ({ version }))
        return { rows, rowCount: rows.length }
      }
      return { rows: [], rowCount: 0 }
    },
    release: () => {},
  }
  const connect = db.connect
  db.connect = (async () => client) as unknown as typeof db.connect
  try { await migrate() } finally { db.connect = connect }
  return statements
}

const ranSchema = (statements: { text: string }[]) =>
  statements.some(({ text }) => text.includes('ADD COLUMN IF NOT EXISTS question jsonb'))

test('an upgrade from a database marked version 15 applies the later schema changes', async () => {
  // 1.6.0 through 1.9.0 marked their schema as version 15, before the task limit, checklist and question columns. 1.10.0 through 1.17.0 kept that number.
  const statements = await migrateWith([15])
  assert.ok(ranSchema(statements))
  const recorded = statements.find(({ text }) => text.startsWith('INSERT INTO schema_migrations'))
  assert.deepEqual(recorded?.values, [schemaVersion])
  assert.notEqual(schemaVersion, 15)
  assert.equal(statements.at(-1)?.text, 'COMMIT')
})

test('a database that applied the current schema does not run it again', async () => {
  const statements = await migrateWith([15, schemaVersion])
  assert.ok(!ranSchema(statements))
  assert.ok(!statements.some(({ text }) => text.startsWith('INSERT INTO schema_migrations')))
})
