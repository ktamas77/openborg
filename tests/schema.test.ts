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

test('a new agent reads and changes the shared folder, and an upgrade keeps what each agent had', async () => {
  const schema = (await migrateWith([15])).map(({ text }) => text).join('\n')
  // A column added with a default fills the rows that are there, so agents from before the folder get what new ones do.
  assert.match(schema, /ADD COLUMN IF NOT EXISTS shared_folder text NOT NULL DEFAULT 'write' CHECK \(shared_folder IN \('off','read','write'\)\)/)
  assert.match(schema, /ALTER TABLE agents ALTER COLUMN shared_folder SET DEFAULT 'write'/)
  // Changing the default leaves the setting of every agent that has one. A stored 'read' may be the owner's choice.
  assert.doesNotMatch(schema, /UPDATE agents SET shared_folder/)
  assert.match(schema, /CREATE TABLE IF NOT EXISTS shared_folder \(singleton boolean PRIMARY KEY CHECK \(singleton\), enabled boolean NOT NULL\)/)
  // The switch has no row until the owner sets it, and no row reads as on.
  assert.doesNotMatch(schema, /INSERT INTO shared_folder/)
  assert.match(schema, /CREATE TABLE IF NOT EXISTS computer_idle_stop \(\n\s+singleton boolean PRIMARY KEY CHECK \(singleton\), minutes int NOT NULL CHECK \(minutes = 0 OR minutes BETWEEN 5 AND 1440\)\n\s+\);/)
  assert.doesNotMatch(schema, /INSERT INTO computer_idle_stop/)
})

test('an upgrade leaves every computer the memory it had until the owner chooses for an agent', async () => {
  const schema = (await migrateWith([15])).map(({ text }) => text).join('\n')
  // No default: the agents that exist keep what every computer gets. The range is the one the environment allows.
  assert.match(schema, /ALTER TABLE agents ADD COLUMN IF NOT EXISTS computer_memory_mb int CHECK \(computer_memory_mb BETWEEN 1024 AND 262144\);/)
  assert.doesNotMatch(schema, /computer_memory_mb int[^;]*(NOT NULL|DEFAULT)/)
})
