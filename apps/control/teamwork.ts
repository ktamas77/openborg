import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { db } from './db.ts'
import { RuntimeError } from './runtime.ts'

const id = z.uuid()
const settingsChange = z.discriminatedUnion('action', [
  z.object({ action: z.literal('section'), name: z.string().trim().min(1).max(60) }),
  z.object({ action: z.literal('move'), section: id, direction: z.enum(['up', 'down']) }),
  z.object({ action: z.literal('assign'), agent: id, section: id.nullable() }),
  z.object({ action: z.literal('coordinator'), agent: id.nullable() }),
  z.object({ action: z.literal('grant'), sender: id, recipient: id, message: z.boolean(), delegate: z.boolean() }),
])

export async function teamRecipients(sender: string) {
  const { rows } = await db.query<{ id: string; name: string; message: boolean; delegate: boolean }>(`
    SELECT a.id, a.name, g.message, g.delegate
    FROM teamwork_grants g JOIN agents a ON a.id=g.recipient
    WHERE g.sender=$1 AND a.halt_state='enabled' ORDER BY a.name, a.id
  `, [sender])
  return rows
}

export async function teamActivity(agent: string, limit = 25) {
  const { rows } = await db.query(`
    SELECT t.id, t.kind, t.sender, s.name AS sender_name, t.recipient, a.name AS recipient_name,
      t.content, t.created_at, t.child_run, r.status, left(r.output, 4000) AS output
    FROM teamwork_activity t JOIN agents s ON s.id=t.sender JOIN agents a ON a.id=t.recipient
    LEFT JOIN runs r ON r.id=t.child_run
    WHERE t.sender=$1 OR t.recipient=$1 ORDER BY t.created_at DESC,t.id DESC LIMIT $2
  `, [agent, limit])
  return rows
}

const transfer = z.object({
  recipient: id, content: z.string().trim().min(1).max(4000),
})
export async function transferToAgent(run: string, agent: string, kind: 'message' | 'delegate', input: unknown) {
  const parsed = transfer.safeParse(input)
  if (!parsed.success) return { text: 'Choose a granted agent and enter up to 4,000 characters.' }
  const { recipient, content } = parsed.data
  const client = await db.connect()
  let committed = false
  try {
    await client.query('BEGIN')
    try {
      const { rows: [source] } = await client.query<{ team_path: string[] }>(`
        SELECT r.team_path FROM runs r
        WHERE r.id=$1 AND r.agent_id=$2 AND r.status='running' AND NOT r.cancel_requested
          AND r.mcp_key_id IS NULL AND r.automation_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM slack_events e WHERE e.run_id=r.id)
        FOR UPDATE
      `, [run, agent])
      if (!source) return { text: 'Teamwork requires an active task from the owner workspace.' }
      const { rows: [grant] } = await client.query<{ message: boolean; delegate: boolean }>(`
        SELECT message, delegate FROM teamwork_grants WHERE sender=$1 AND recipient=$2 FOR SHARE
      `, [agent, recipient])
      if (!grant?.[kind]) return { text: 'The owner has not granted this action for that agent.' }
      const path = [...source.team_path, agent]
      if (kind === 'delegate' && (path.length > 2 || path.includes(recipient))) {
        return { text: 'Delegation cannot return to an ancestor or go beyond two handoffs.' }
      }
      const { rows: activity } = await client.query<{ id: string; recipient: string; content: string; child_run: string | null }>(
        'SELECT id,recipient,content,child_run FROM teamwork_activity WHERE source_run=$1 AND kind=$2', [run, kind],
      )
      const existing = activity.find(item => item.recipient === recipient && item.content === content)
      if (existing) return { text: 'Already recorded as ' + (existing.child_run ?? existing.id) }
      if (activity.length >= (kind === 'delegate' ? 2 : 8)) return { text: 'This task reached its teamwork limit.' }
      const child = kind === 'delegate' ? randomUUID() : null
      if (child) {
        const target = await client.query("SELECT id FROM agents WHERE id=$1 AND halt_state='enabled' AND NOT work_paused FOR SHARE", [recipient])
        if (!target.rowCount) return { text: 'That agent is halted.' }
        const { rowCount } = await client.query(`
          INSERT INTO runs (id,agent_id,prompt,status,provider,model,browser_profile,team_path)
          SELECT $1,id,$3,'queued',provider,model,browser_profile,$4 FROM agents WHERE id=$2 AND halt_state='enabled'
          ON CONFLICT DO NOTHING
        `, [child, recipient, content, path])
        if (!rowCount) return { text: 'That agent is halted or already has an active task.' }
      }
      const event = randomUUID()
      await client.query(`
        INSERT INTO teamwork_activity (id,kind,source_run,sender,recipient,content,child_run)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
      `, [event, kind, run, agent, recipient, content, child])
      await client.query('COMMIT')
      committed = true
      return { text: child ? 'Delegated task ' + child : 'Sent message ' + event }
    } finally {
      if (!committed) await client.query('ROLLBACK')
    }
  } finally { client.release() }
}

export function teamworkRoutes(app: FastifyInstance) {
  app.get('/api/teamwork', async () => {
    const [sections, agents, coordinator, grants] = await Promise.all([
      db.query('SELECT id,name FROM agent_sections ORDER BY position,id'),
      db.query('SELECT id,name,section_id FROM agents ORDER BY created_at,id'),
      db.query('SELECT agent_id FROM teamwork_coordinator WHERE singleton=true'),
      db.query('SELECT sender,recipient,message,delegate FROM teamwork_grants ORDER BY sender,recipient'),
    ])
    return { sections: sections.rows, agents: agents.rows, coordinator: coordinator.rows[0]?.agent_id ?? null, grants: grants.rows }
  })
  app.post('/api/teamwork', async (request, reply) => {
    const change = settingsChange.parse(request.body)
    try {
      switch (change.action) {
        case 'section':
          await db.query('INSERT INTO agent_sections (id,name) VALUES ($1,$2)', [randomUUID(), change.name])
          break
        case 'move': {
          const client = await db.connect()
          try {
            await client.query('BEGIN')
            await client.query('SELECT pg_advisory_xact_lock(4107211)')
            await client.query(`
            WITH current AS (SELECT id,position FROM agent_sections WHERE id=$1),
            neighbor AS (
              SELECT s.id,s.position FROM agent_sections s,current c
              WHERE ($2='up' AND s.position<c.position) OR ($2='down' AND s.position>c.position)
              ORDER BY CASE WHEN $2='up' THEN -s.position ELSE s.position END,s.id LIMIT 1
            )
            UPDATE agent_sections s SET position=CASE WHEN s.id=c.id THEN n.position ELSE c.position END
            FROM current c, neighbor n WHERE s.id IN (c.id,n.id)
            `, [change.section, change.direction])
            await client.query('COMMIT')
          } catch (error) {
            await client.query('ROLLBACK')
            throw error
          } finally { client.release() }
          break
        }
        case 'assign': {
          const result = await db.query('UPDATE agents SET section_id=$2 WHERE id=$1', [change.agent, change.section])
          if (!result.rowCount) throw new RuntimeError(404, 'Agent not found')
          break
        }
        case 'coordinator':
          await db.query(`
            INSERT INTO teamwork_coordinator (singleton,agent_id) VALUES (true,$1)
            ON CONFLICT (singleton) DO UPDATE SET agent_id=excluded.agent_id
          `, [change.agent])
          break
        case 'grant':
          if (change.sender === change.recipient) throw new RuntimeError(400, 'Choose two different agents')
          if (change.message || change.delegate) {
            await db.query(`
              INSERT INTO teamwork_grants (sender,recipient,message,delegate) VALUES ($1,$2,$3,$4)
              ON CONFLICT (sender,recipient) DO UPDATE SET message=excluded.message,delegate=excluded.delegate
            `, [change.sender, change.recipient, change.message, change.delegate])
          } else {
            await db.query('DELETE FROM teamwork_grants WHERE sender=$1 AND recipient=$2', [change.sender, change.recipient])
          }
      }
      return reply.code(204).send()
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === '23503') throw new RuntimeError(404, 'Agent or section not found')
      if (code === '23505') throw new RuntimeError(409, 'That section already exists')
      throw error
    }
  })
  app.get<{ Params: { agent: string } }>('/api/teamwork/:agent', request => teamActivity(id.parse(request.params.agent)))
}
