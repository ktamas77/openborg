import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z } from 'zod'
import { agentName } from './agent-name.ts'
import { db } from './db.ts'
import { runtime, RuntimeError } from './runtime.ts'

const scope = z.enum(['chat', 'rename', 'cancel'])
type Access = { id: string; agents: string[] | null; scopes: string[] }
const digest = (token: string) => createHash('sha256').update(token).digest('hex')
const content = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] })

async function readAccess(hash: string, client?: PoolClient) {
  const { rows: [key] } = await (client ?? db).query<Access>(
    'SELECT id,agents,scopes FROM mcp_access_keys WHERE digest=$1 AND revoked_at IS NULL' + (client ? ' FOR SHARE' : ''), [hash],
  )
  return key
}

async function useKey(hash: string, permission: string, agent: string | undefined, action: (key: Access, client: PoolClient) => Promise<unknown>) {
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    const key = await readAccess(hash, client)
    if (!key || (permission !== 'read' && !key.scopes.includes(permission)) || (agent && key.agents && !key.agents.includes(agent))) {
      throw new Error('MCP key does not permit this operation')
    }
    const result = await action(key, client)
    await client.query('COMMIT')
    return content(result)
  } catch (failure) {
    await client.query('ROLLBACK')
    const message = (failure as { code?: string }).code === '23505' ? 'This agent already has an active run or this request ID is already in use'
      : failure instanceof RuntimeError ? failure.message : 'MCP operation unavailable'
    return { ...content({ error: message }), isError: true }
  } finally { client.release() }
}

function mcpTools(hash: string, access: Access) {
  const server = new McpServer({ name: 'OpenBorg', version: '1.0' })
  server.registerTool('list_agents', { description: 'List the OpenBorg agents available to this key.' }, () =>
    useKey(hash, 'read', undefined, async (key, client) => (await client.query(
      'SELECT id,name,provider,model,halt_state FROM agents WHERE $1::uuid[] IS NULL OR id=ANY($1) ORDER BY name,id LIMIT 200', [key.agents],
    )).rows))
  server.registerTool('read_conversation', {
    description: 'Read recent messages, replies, and status for an agent. Use run_id to look up a specific run.',
    inputSchema: { agent_id: z.uuid(), run_id: z.uuid().optional(), limit: z.number().int().min(1).max(20).default(10) },
  }, ({ agent_id, run_id, limit }) => useKey(hash, 'read', agent_id, async (_key, client) => (await client.query(
    `SELECT r.id,r.prompt,left(r.output,20000) AS output,r.status,r.created_at,r.finished_at,
        CASE WHEN e.run_id IS NOT NULL THEN 'slack' WHEN r.mcp_key_id IS NOT NULL THEN 'mcp'
          WHEN cardinality(r.team_path)>0 THEN 'team' ELSE 'web' END AS source,
        CASE WHEN e.run_id IS NOT NULL OR n.shared_conversation IS NOT NULL THEN CASE WHEN n.state='sent' AND n.starter_ts IS NOT NULL AND NOT n.conversation_finished
        THEN 'working' ELSE n.state END END AS slack_delivery
      FROM runs r LEFT JOIN slack_events e ON e.run_id=r.id LEFT JOIN notification_outbox n ON n.run_id=r.id
      WHERE r.agent_id=$1 AND ($2::uuid IS NULL OR r.id=$2) AND r.automation_id IS NULL
      ORDER BY r.created_at DESC,r.id DESC LIMIT $3`, [agent_id, run_id ?? null, limit],
  )).rows.reverse()))
  if (access.scopes.includes('chat')) server.registerTool('send_message', {
    description: 'Send a message to an agent. Supply a unique request_id and reuse it on transport retries. The task continues after disconnect.',
    inputSchema: { agent_id: z.uuid(), request_id: z.uuid(), prompt: z.string().trim().min(1).max(10000) },
  }, ({ agent_id, request_id, prompt }) => useKey(hash, 'chat', agent_id, async (key, client) => {
    const { rows: [agent] } = await client.query('SELECT provider,model,browser_profile,halt_state FROM agents WHERE id=$1 FOR UPDATE', [agent_id])
    if (!agent) throw new RuntimeError(404, 'Agent not found')
    const { rows: [prior] } = await client.query(
      'SELECT id,agent_id,prompt,status FROM runs WHERE mcp_key_id=$1 AND mcp_request_id=$2', [key.id, request_id],
    )
    if (prior) {
      if (prior.agent_id !== agent_id || prior.prompt !== prompt) throw new RuntimeError(409, 'Use a new request ID for different work')
      return { id: prior.id, status: prior.status }
    }
    if (agent.halt_state !== 'enabled') throw new RuntimeError(409, 'Resume the agent before starting work')
    const computer = await runtime<{ ownerControl: boolean }>('/agents/' + agent_id)
    if (computer.ownerControl) throw new RuntimeError(409, 'Release desktop takeover before sending work')
    const { rows: [run] } = await client.query(`
      INSERT INTO runs (id,agent_id,prompt,status,provider,model,browser_profile,mcp_key_id,mcp_request_id,shared_conversation)
      VALUES ($1,$2,$3,'queued',$4,$5,$6,$7,$8,(SELECT conversation_id FROM slack_bindings WHERE agent_id=$2)) RETURNING id,status
    `, [randomUUID(), agent_id, prompt, agent.provider, agent.model, agent.browser_profile, key.id, request_id])
    return run
  }))
  if (access.scopes.includes('rename')) server.registerTool('rename_agent', {
    description: 'Change an agent’s display name and keep its computer, permissions, and conversation.',
    inputSchema: { agent_id: z.uuid(), name: agentName },
  }, ({ agent_id, name }) => useKey(hash, 'rename', agent_id, async (_key, client) => {
    const { rows: [agent] } = await client.query('UPDATE agents SET name=$2 WHERE id=$1 RETURNING id,name', [agent_id, name])
    if (!agent) throw new RuntimeError(404, 'Agent not found')
    return agent
  }))
  if (access.scopes.includes('cancel')) server.registerTool('cancel_run', {
    description: 'Request cancellation of an active task on a granted agent.',
    inputSchema: { agent_id: z.uuid(), run_id: z.uuid() },
  }, ({ agent_id, run_id }) => useKey(hash, 'cancel', agent_id, async (_key, client) => {
    const { rowCount } = await client.query(`
      UPDATE runs SET cancel_requested=true,
        finished_at=CASE WHEN status='queued' THEN now() ELSE finished_at END,
        status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END
      WHERE id=$1 AND agent_id=$2 AND status IN ('queued','running') AND automation_id IS NULL
    `, [run_id, agent_id])
    if (!rowCount) throw new RuntimeError(409, 'Run is no longer active')
    return { id: run_id, cancellation_requested: true }
  }))
  return server
}

export function mcpAccessRoutes(app: FastifyInstance, origin: string) {
  app.get('/api/settings/mcp', async () => ({
    keys: (await db.query('SELECT id,name,agents,scopes,created_at FROM mcp_access_keys WHERE revoked_at IS NULL ORDER BY created_at DESC')).rows,
  }))
  app.post('/api/settings/mcp', async (request, reply) => {
    const { name, agents, scopes } = z.object({
      name: agentName, agents: z.array(z.uuid()).min(1).max(100).nullable(), scopes: z.array(scope).max(3),
    }).parse(request.body)
    const allowed = agents && [...new Set(agents)]
    if (allowed && (await db.query('SELECT id FROM agents WHERE id=ANY($1)', [allowed])).rowCount !== allowed.length) {
      throw new RuntimeError(400, 'Choose existing agents')
    }
    const token = 'obm_' + randomBytes(32).toString('hex')
    const id = randomUUID()
    await db.query('INSERT INTO mcp_access_keys (id,name,digest,agents,scopes) VALUES ($1,$2,$3,$4,$5)',
      [id, name, digest(token), allowed, [...new Set(scopes)]])
    return reply.code(201).send({ id, token, endpoint: origin + '/mcp' })
  })
  app.post<{ Params: { id: string } }>('/api/settings/mcp/:id/revoke', async (request, reply) => {
    await db.query('UPDATE mcp_access_keys SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL', [z.uuid().parse(request.params.id)])
    return reply.code(204).send()
  })
  app.route({
    method: ['GET', 'POST', 'DELETE'],
    url: '/mcp',
    handler: async (request, reply) => {
      const match = /^Bearer (obm_[a-f0-9]{64})$/.exec(request.headers.authorization ?? '')
      const hash = match && digest(match[1])
      const key = hash && await readAccess(hash)
      if (!key || !hash) return reply.code(401).send({ error: 'Valid MCP key required' })
      if (request.method !== 'POST') return reply.header('Allow', 'POST').code(405).send()
      const headers = new Headers()
      for (const name of ['accept', 'content-type', 'mcp-protocol-version']) {
        const value = request.headers[name]
        if (typeof value === 'string') headers.set(name, value)
      }
      const server = mcpTools(hash, key)
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
      await server.connect(transport)
      try {
        const response = await transport.handleRequest(new Request(origin + '/mcp', {
          method: 'POST', headers, body: JSON.stringify(request.body),
        }), { parsedBody: request.body })
        response.headers.forEach((value, name) => reply.header(name, value))
        return reply.code(response.status).send(response.body && Buffer.from(await response.arrayBuffer()))
      } finally { await server.close() }
    },
  })
}
