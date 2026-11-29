import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { db } from './db.ts'
import { RuntimeError } from './runtime.ts'
import { useGitHub } from './vault.ts'

export async function githubRunTool(run: string, agent: string, input: unknown, signal: AbortSignal) {
  const { text, pull } = await useGitHub(agent, input, signal)
  if (!pull) return { text }
  signal.throwIfAborted()
  const { rowCount } = await db.query(`
    INSERT INTO agent_pull_requests (id,agent_id,run_id,credential_id,repository,number,title,status)
    SELECT $1,agent_id,id,$4,$5,$6,$7,$8 FROM runs
    WHERE id=$2 AND agent_id=$3 AND status='running' AND NOT cancel_requested
    ON CONFLICT (agent_id,repository,number) DO UPDATE SET
      run_id=EXCLUDED.run_id, credential_id=EXCLUDED.credential_id, title=EXCLUDED.title,
      status=EXCLUDED.status, reported_at=now(), checked_at=now()
  `, [randomUUID(), run, agent, pull.connection, pull.repository, pull.number, pull.title, pull.status])
  return { text: rowCount ? text : 'This run is no longer active' }
}

export function githubActivityRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/api/agents/:id/pull-requests', async request => {
    const agent = z.uuid().parse(request.params.id)
    const { rows } = await db.query(`
      SELECT id,repository,number,title,status,checked_at FROM agent_pull_requests
      WHERE agent_id=$1 ORDER BY reported_at DESC,id LIMIT 10
    `, [agent])
    return rows
  })

  app.post<{ Params: { id: string; pull: string } }>('/api/agents/:id/pull-requests/:pull/refresh', async request => {
    const agent = z.uuid().parse(request.params.id)
    const id = z.uuid().parse(request.params.pull)
    const { rows: [record] } = await db.query<{
      repository: string; number: number; credential_id: string; checked: string
    }>(`
      SELECT repository,number,credential_id,checked_at::text AS checked FROM agent_pull_requests
      WHERE agent_id=$1 AND id=$2
    `, [agent, id])
    if (!record) throw new RuntimeError(404, 'Pull request unavailable')
    const { text, pull } = await useGitHub(agent, {
      operation: 'track_pull_request', repository: record.repository, number: record.number, connection: record.credential_id,
    }, AbortSignal.timeout(15000))
    if (!pull) throw new RuntimeError(422, text)
    await db.query(`
      UPDATE agent_pull_requests SET status=$3,title=$4,checked_at=now()
      WHERE agent_id=$1 AND id=$2 AND checked_at=$5::timestamptz
    `, [agent, id, pull.status, pull.title, record.checked])
    return { refreshed: true }
  })
}
