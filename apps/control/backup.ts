import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import type { PoolClient } from 'pg'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { db } from './db.ts'
import { runtimeArchive, RuntimeError } from './runtime.ts'
import { failureText, systemLog } from './system-log.ts'

let exporting = false

async function sendArchive(reply: FastifyReply, label: string, collect: (directory: string, signal: AbortSignal) => Promise<string[]>) {
  if (exporting) throw new RuntimeError(409, 'Another export is in progress')
  exporting = true
  const abort = new AbortController()
  reply.raw.once('close', () => abort.abort())
  let directory: string | undefined
  let releasePending: Promise<void> | undefined
  const release = () => releasePending ??= (directory ? rm(directory, { force: true, recursive: true }) : Promise.resolve())
    .finally(() => { exporting = false })
  try {
    directory = await mkdtemp(join(tmpdir(), 'openborg-export-'))
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(15 * 60_000)])
    const manifest = await collect(directory, signal)
    await writeFile(join(directory, 'SHA256SUMS'), manifest.join('\n') + '\n', { mode: 0o600 })
    const filenames = manifest.map(record => record.slice(66))
    abort.signal.throwIfAborted()
    const archive = spawn('tar', ['-czf', '-', '-C', directory, 'SHA256SUMS', ...filenames],
      { stdio: ['ignore', 'pipe', 'ignore'], signal: abort.signal })
    const done = new Promise<void>((resolve, reject) => {
      let failure: Error | undefined
      archive.once('error', error => { failure = error })
      archive.once('close', code => code === 0 && !failure ? resolve() : reject(failure ?? new Error('Archive assembly failed')))
    })
    const cleanupArchive = () => done.catch(() => {}).then(release)
      .catch(failure => systemLog('warn', 'export.staging-kept', { message: failureText(failure) }))
    const stream = Readable.from((async function* () {
      try {
        yield* archive.stdout
        await done
      } finally {
        await cleanupArchive()
      }
    })())
    void done.catch(() => {})
    stream.once('close', () => { void cleanupArchive() })
    reply.raw.once('close', () => stream.destroy())
    return reply.header('Content-Disposition', 'attachment; filename="' + label + '.tar.gz"')
      .type('application/gzip').send(stream)
  } catch (error) {
    await release()
    throw error
  }
}

async function saveArchive(directory: string, filename: string, path: string, signal: AbortSignal) {
  const source = await runtimeArchive(path, signal)
  if (!source) return []
  const digest = createHash('sha256')
  const measured = new Transform({ transform(chunk, _encoding, callback) {
    digest.update(chunk)
    callback(null, chunk)
  } })
  await pipeline(Readable.fromWeb(source as unknown as NodeReadableStream<Uint8Array>), measured, createWriteStream(join(directory, filename), { mode: 0o600 }), { signal })
  return [digest.digest('hex') + '  ' + filename]
}

async function* agentRecords(client: PoolClient, id: string, agent: unknown) {
  const tables = [
    ['profiles', 'SELECT * FROM browser_profiles WHERE agent_id=$1 ORDER BY id'],
    ['automations', 'SELECT * FROM automations WHERE agent_id=$1 ORDER BY id'],
    ['automation_occurrences', 'SELECT o.* FROM automation_occurrences o JOIN automations a ON a.id=o.automation_id WHERE a.agent_id=$1 ORDER BY o.scheduled_for'],
    ['runs', 'SELECT * FROM runs WHERE agent_id=$1 ORDER BY created_at,id'],
    ['teamwork_activity', 'SELECT * FROM teamwork_activity WHERE sender=$1 OR recipient=$1 ORDER BY created_at,id'],
    ['model_calls', 'SELECT c.* FROM model_calls c JOIN runs r ON r.id=c.run_id WHERE r.agent_id=$1 ORDER BY r.created_at,c.round'],
    ['pull_requests', 'SELECT * FROM agent_pull_requests WHERE agent_id=$1 ORDER BY reported_at,id'],
    ['spending_limits', 'SELECT * FROM spending_limits WHERE agent_id=$1 ORDER BY period'],
    ['slack_events', 'SELECT e.event_id,e.binding_id,e.thread_ts,e.user_id,e.prompt,e.run_id,e.created_at FROM slack_events e JOIN runs r ON r.id=e.run_id WHERE r.agent_id=$1 ORDER BY e.created_at,e.event_id'],
    ['vault_grants', 'SELECT credential_id FROM vault_grants WHERE agent_id=$1 ORDER BY credential_id'],
  ]
  yield '{"format":1,"agent":' + JSON.stringify(agent)
  for (const [name, query] of tables) {
    // Cursors keep histories larger than the control plane's memory within the same database snapshot.
    await client.query('DECLARE backup_rows NO SCROLL CURSOR FOR ' + query, [id])
    yield ',"' + name + '":['
    let separator = ''
    for (;;) {
      const { rows } = await client.query('FETCH FORWARD 100 FROM backup_rows')
      if (!rows.length) break
      yield separator + rows.map(row => JSON.stringify(row)).join(',')
      separator = ','
    }
    await client.query('CLOSE backup_rows')
    yield ']'
  }
  yield '}'
}

async function exportAgent(id: string, directory: string, signal: AbortSignal) {
  const client = await db.connect()
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
    const { rows: [agent] } = await client.query('SELECT * FROM agents WHERE id=$1 FOR UPDATE', [id])
    if (!agent) throw new RuntimeError(404, 'Agent not found')
    const live = await client.query("SELECT id FROM runs WHERE agent_id=$1 AND status IN ('running','queued') LIMIT 1", [id])
    if (live.rowCount) throw new RuntimeError(409, 'Finish or cancel the current task before exporting')
    const digest = createHash('sha256')
    const records = Readable.from((async function* () {
      for await (const part of agentRecords(client, id, agent)) {
        digest.update(part)
        yield part
      }
    })())
    await pipeline(records, createWriteStream(join(directory, 'agent.json'), { mode: 0o600 }), { signal })
    const contents = [digest.digest('hex') + '  agent.json']
    for (const kind of ['home', 'workspace']) {
      contents.push(...await saveArchive(directory, 'openborg-' + kind + '-' + id + '.tar.gz', '/agents/' + id + '/archives/' + kind, signal))
    }
    await client.query('COMMIT')
    return contents
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}

export function backupRoutes(app: FastifyInstance) {
  app.get('/api/settings/export', { exposeHeadRoute: false }, async (_request, reply) => sendArchive(reply, 'openborg-settings',
    (directory, signal) => saveArchive(directory, 'database.dump', '/archives/database', signal)))
  app.get<{ Params: { id: string } }>('/api/agents/:id/export', { exposeHeadRoute: false }, async (request, reply) => {
    const id = z.uuid().parse(request.params.id)
    return sendArchive(reply, 'openborg-agent-' + id, (directory, signal) => exportAgent(id, directory, signal))
  })
}
