import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { db } from './db.ts'
import { RuntimeError } from './runtime.ts'
import { credentialKinds, seal, unseal, vaultKey, type CredentialKind } from './vault-crypto.ts'
import { slackConnection, slackHistory, slackRequest, testSlackConnection, type SlackConnection } from './slack.ts'
import { githubConnection, githubRead, githubRequest, pullSummary, resolvedGitHubApp, validateGitHubKey } from './github.ts'
import { cloudConnection, cloudRead, validCloudResource } from './cloud.ts'
import { isCloudKind } from './cloud-kinds.ts'
import { googleConnection, googleRead, validGoogleResource, type GoogleConnection } from './google.ts'
import { isGoogleKind, type GoogleKind } from './google-kinds.ts'
import { serviceKinds, services, type ServiceKind } from './service-kinds.ts'
import { discoverMCP, invokeMCP, mcpEndpoint, MCPChanged, mcpRegistration, mcpServer, type MCPTool } from './mcp.ts'
import { openbaoConfigured } from './openbao.ts'
import { secretSource } from './secret-source.ts'

const idSchema = z.uuid()
const serviceReadRequest = z.object({ connection: z.uuid(), resource: z.string().max(240), operation: z.string().max(24) })
const mcpRequest = z.object({ connection: z.uuid(), arguments_json: z.string().max(10_000) })
const key = vaultKey()

function requireKey() {
  if (!key) throw new RuntimeError(503, 'Set OPENBORG_VAULT_KEY on the server to enable the vault')
  return key
}

async function audit(client: Pool | PoolClient, action: string, credentialId: string, agentId?: string, detail?: string) {
  await client.query('INSERT INTO vault_audit (action, credential_id, agent_id, detail) VALUES ($1,$2,$3,$4)',
    [action, credentialId, agentId ?? null, detail ?? null])
}

async function transaction<T>(work: (client: PoolClient) => Promise<T>) {
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

export async function storeGoogleConnection(kind: GoogleKind, name: string, connection: GoogleConnection) {
  if (kind !== 'google_sheets' && connection.allowWrites) throw new RuntimeError(400, 'Writes are available only for Google Sheets')
  const id = randomUUID()
  await transaction(async client => {
    await client.query('INSERT INTO vault_credentials (id,name,kind,sealed,metadata) VALUES ($1,$2,$3,$4,$5)', [
      id, name, kind, seal(requireKey(), id, kind, JSON.stringify(connection)),
      { resources: connection.resources, source: 'vault', allowModelProcessing: true, allowWrites: connection.allowWrites },
    ])
    await audit(client, 'created', id)
  })
  return { id, name, kind }
}

export function vault(app: FastifyInstance, googleOAuth: boolean) {
  app.post('/api/vault/mcp/discover', async request => {
    requireKey()
    const server = mcpServer.parse(request.body)
    try { mcpEndpoint(server.endpoint) }
    catch { throw new RuntimeError(400, 'Use an HTTPS URL configured in OPENBORG_MCP_ENDPOINTS') }
    try { return await discoverMCP(server, AbortSignal.timeout(15_000)) }
    catch { throw new RuntimeError(422, 'Could not list MCP tools. Check the endpoint, token, and transport.') }
  })
  app.get('/api/vault', async () => {
    if (!key) return { enabled: false, credentials: [], audit: [] }
    const [credentials, events] = await Promise.all([
      db.query(`
        SELECT c.id, c.name, c.kind, c.metadata, c.revoked_at,
          ARRAY(SELECT agent_id FROM vault_grants WHERE credential_id = c.id) AS grants
        FROM vault_credentials c ORDER BY c.created_at DESC
      `),
      db.query(`SELECT a.id, a.action, a.created_at, a.detail, c.name, COALESCE(g.name, a.agent_id::text) AS agent
        FROM vault_audit a JOIN vault_credentials c ON c.id = a.credential_id LEFT JOIN agents g ON g.id = a.agent_id
        ORDER BY a.id DESC LIMIT 50`),
    ])
    return { enabled: true, openbao: openbaoConfigured(), googleOAuth, credentials: credentials.rows, audit: events.rows }
  })
  app.post('/api/vault', async (request, reply) => {
    const encryption = requireKey()
    const { name, kind, value, connection, slack, cloud, google, mcp } = z.object({
      name: z.string().trim().min(1).max(80),
      kind: z.enum(credentialKinds),
      value: z.string().min(1).max(12000).optional(),
      connection: githubConnection.optional(),
      slack: slackConnection.optional(),
      cloud: cloudConnection.optional(),
      google: googleConnection.extend({ allowModelProcessing: z.literal(true) }).optional(),
      mcp: mcpRegistration.optional(),
    }).parse(request.body)
    if (kind === 'github_app' ? !connection : kind === 'slack_bot' ? !slack : isCloudKind(kind) ? !cloud : isGoogleKind(kind) ? !google : kind === 'mcp' ? !mcp : !value) {
      throw new RuntimeError(400, 'Fill in the credential fields')
    }
    if (isCloudKind(kind) && cloud?.resources.some(id => !validCloudResource(kind, id))) {
      throw new RuntimeError(400, 'Check the resource IDs for ' + services[kind].name)
    }
    if (isGoogleKind(kind) && google) {
      if (google.resources.some(id => !validGoogleResource(kind, id))) {
        throw new RuntimeError(400, 'Check the resource IDs or ranges for ' + services[kind].name)
      }
      return reply.code(201).send(await storeGoogleConnection(kind, name, google))
    }
    if (connection?.privateKey && kind === 'github_app') {
      try { validateGitHubKey(connection.privateKey) }
      catch { throw new RuntimeError(400, 'Enter a valid GitHub App RSA private key') }
    }
    const id = randomUUID()
    const github = kind === 'github_app' ? connection : undefined
    const slackBot = kind === 'slack_bot' ? slack : undefined
    const cloudToken = isCloudKind(kind) ? cloud : undefined
    if ((github?.openbao || slackBot?.openbao || cloudToken?.openbao) && !openbaoConfigured()) {
      throw new RuntimeError(422, 'Set the OpenBao address and read token on the server')
    }
    const mcpTool = kind === 'mcp' ? mcp : undefined
    let approved: MCPTool | undefined
    if (mcpTool) {
      try {
        approved = (await discoverMCP(mcpTool, AbortSignal.timeout(15_000)))
          .find(tool => tool.name === mcpTool.tool && tool.fingerprint === mcpTool.fingerprint)
      } catch { throw new RuntimeError(422, 'Could not verify the MCP tool. Check the endpoint and token.') }
      if (!approved) throw new RuntimeError(409, 'The MCP tool changed. Inspect the list again before saving.')
    }
    const brokered = github ?? slackBot ?? cloudToken ?? mcpTool
    await transaction(async client => {
      await client.query('INSERT INTO vault_credentials (id, name, kind, sealed, metadata) VALUES ($1,$2,$3,$4,$5)', [
        id, name, kind, seal(encryption, id, kind, brokered ? JSON.stringify(brokered) : value!),
        github ? { repositories: github.repositories, source: secretSource(github) }
          : slackBot ? { channels: slackBot.channels, source: secretSource(slackBot), notifications: slackBot.notifications, messages: slackBot.messages }
          : cloudToken ? { resources: cloudToken.resources, source: secretSource(cloudToken) }
          : approved ? { tool: approved.name, inputSchema: approved.inputSchema, source: 'vault' } : {},
      ])
      await audit(client, 'created', id)
    })
    return reply.code(201).send({ id, name, kind })
  })
  app.post<{ Params: { id: string } }>('/api/vault/:id/grants', async request => {
    requireKey()
    const id = idSchema.parse(request.params.id)
    const { agent, allow } = z.object({ agent: z.uuid(), allow: z.boolean() }).parse(request.body)
    return transaction(async client => {
      const found = await client.query('SELECT id FROM vault_credentials WHERE id = $1 AND revoked_at IS NULL FOR UPDATE', [id])
      if (!found.rowCount) throw new RuntimeError(404, 'Credential unavailable')
      const target = await client.query('SELECT id FROM agents WHERE id = $1', [agent])
      if (!target.rowCount) throw new RuntimeError(404, 'Agent not found')
      const change = allow
        ? await client.query('INSERT INTO vault_grants VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, agent])
        : await client.query('DELETE FROM vault_grants WHERE credential_id = $1 AND agent_id = $2', [id, agent])
      if (change.rowCount) await audit(client, allow ? 'granted' : 'grant_revoked', id, agent)
      return { allowed: allow }
    })
  })
  app.post<{ Params: { id: string } }>('/api/vault/:id/test', async request => {
    const encryption = requireKey()
    const id = idSchema.parse(request.params.id)
    const { rows: [item] } = await db.query<{ kind: CredentialKind; sealed: Buffer }>(
      'SELECT kind, sealed FROM vault_credentials WHERE id = $1 AND kind = ANY($2) AND revoked_at IS NULL',
      [id, ['github_app', 'slack_bot', ...serviceKinds]],
    )
    if (!item) throw new RuntimeError(404, 'Connection unavailable')
    const signal = AbortSignal.timeout(15000)
    try {
      const secret = JSON.parse(unseal(encryption, id, item.kind, item.sealed))
      if (item.kind === 'slack_bot') {
        await testSlackConnection(slackConnection.parse(secret), signal)
      } else if (isCloudKind(item.kind)) {
        const connection = cloudConnection.parse(secret)
        await cloudRead(item.kind, connection, connection.resources[0], services[item.kind].operations[0], signal)
      } else if (isGoogleKind(item.kind)) {
        const connection = googleConnection.parse(secret)
        await googleRead(item.kind, connection, connection.resources[0], services[item.kind].operations[0], signal)
      } else {
        const github = await resolvedGitHubApp(githubConnection.parse(secret), signal)
        await githubRead(github, { connection: id, repository: github.repositories[0], operation: 'repository' }, signal)
      }
      await audit(db, 'tested', id)
      return { ready: true }
    } catch {
      await audit(db, 'test_failed', id)
      throw new RuntimeError(422, 'Could not verify the connection. Check the credential source and resource permissions.')
    }
  })
  app.post<{ Params: { id: string } }>('/api/vault/:id/revoke', async request => {
    requireKey()
    const id = idSchema.parse(request.params.id)
    return transaction(async client => {
      const change = await client.query('UPDATE vault_credentials SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [id])
      if (change.rowCount) {
        await client.query('DELETE FROM vault_grants WHERE credential_id = $1', [id])
        await audit(client, 'revoked', id)
      }
      return { revoked: true }
    })
  })
}

export async function serviceConnections(agent: string) {
  if (!key) return []
  const { rows } = await db.query<{ id: string; name: string; kind: ServiceKind; resources: string[]; allowWrites: boolean }>(`
    SELECT c.id, c.name, c.kind, c.metadata -> 'resources' AS resources,
      COALESCE(c.metadata -> 'allowWrites', 'false'::jsonb) AS "allowWrites"
    FROM vault_credentials c JOIN vault_grants g ON g.credential_id = c.id
    WHERE c.kind = ANY($2) AND c.revoked_at IS NULL AND g.agent_id = $1
  `, [agent, serviceKinds])
  return rows
}

export async function useService(kind: ServiceKind, agent: string, input: unknown, signal: AbortSignal) {
  const args = serviceReadRequest.safeParse(input)
  if (!key || !args.success) return { text: 'Select a granted connection, resource ID, and read operation' }
  const { connection, resource, operation } = args.data
  const { rows: [record] } = await db.query<{ sealed: Buffer; allowed: boolean; resources: string[] | null }>(`
    SELECT c.sealed, (g.agent_id IS NOT NULL AND c.revoked_at IS NULL) AS allowed, c.metadata -> 'resources' AS resources
    FROM vault_credentials c LEFT JOIN vault_grants g ON g.credential_id = c.id AND g.agent_id = $2
    WHERE c.id = $1 AND c.kind = $3
  `, [connection, agent, kind])
  if (!record) return { text: 'Connection unavailable' }
  const operations: readonly string[] = services[kind].operations
  const valid = isCloudKind(kind) ? validCloudResource(kind, resource) : validGoogleResource(kind, resource)
  const allowedOperation = operations.includes(operation) ? operation : undefined
  if (!allowedOperation || !valid || !record.allowed || !record.resources?.includes(resource)) {
    await audit(db, 'denied', connection, agent, allowedOperation)
    return { text: 'Connection, resource, or operation unavailable' }
  }
  const detail = allowedOperation + ' ' + resource
  try {
    const secret = JSON.parse(unseal(key, connection, kind, record.sealed))
    const limit = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    const text = isCloudKind(kind)
      ? await cloudRead(kind, cloudConnection.parse(secret), resource, operation, limit)
      : await googleRead(kind, googleConnection.parse(secret), resource, operation, limit)
    await audit(db, 'used', connection, agent, detail)
    return { text }
  } catch {
    await audit(db, 'failed', connection, agent, detail)
    return { text: services[kind].name + ' request failed. Check the credential and resource permissions.' }
  }
}

export async function grantedSheets(id: string, agent: string, resource: string) {
  if (!key) return
  const { rows: [record] } = await db.query<{ sealed: Buffer }>(`
    SELECT c.sealed FROM vault_credentials c JOIN vault_grants g ON g.credential_id=c.id
    WHERE c.id=$1 AND g.agent_id=$2 AND c.kind='google_sheets' AND c.revoked_at IS NULL
      AND c.metadata -> 'allowWrites' = 'true'::jsonb
  `, [id, agent])
  if (!record) return
  const parsed = googleConnection.parse(JSON.parse(unseal(key, id, 'google_sheets', record.sealed)))
  if (parsed.allowWrites && parsed.resources.includes(resource)) return parsed
  await auditSheets('denied', id, agent, resource)
}

export async function auditSheets(action: string, id: string, agent: string, resource: string) {
  await audit(db, action, id, agent, action === 'denied' ? 'update_values' : 'update_values ' + resource)
}

export async function githubConnections(agent: string) {
  if (!key) return []
  const { rows } = await db.query<{ id: string; name: string; metadata: { repositories: string[] } }>(`
    SELECT c.id, c.name, c.metadata
    FROM vault_credentials c JOIN vault_grants g ON g.credential_id = c.id
    WHERE c.kind = 'github_app' AND c.revoked_at IS NULL AND g.agent_id = $1
  `, [agent])
  return rows.map(row => ({ id: row.id, name: row.name, repositories: row.metadata.repositories }))
}

export async function useGitHub(agent: string, input: unknown, signal: AbortSignal) {
  const args = githubRequest.safeParse(input)
  if (!key || !args.success) return { text: 'GitHub requires a granted connection, repository, and read operation' }
  const request = args.data
  const { rows } = await db.query<{ kind: CredentialKind; sealed: Buffer; allowed: boolean; revoked_at: Date | null }>(`
    SELECT c.kind, c.sealed, c.revoked_at, (g.agent_id IS NOT NULL) AS allowed FROM vault_credentials c
    LEFT JOIN vault_grants g ON g.credential_id = c.id AND g.agent_id = $2
    WHERE c.id = $1
  `, [request.connection, agent])
  const item = rows[0]
  if (!item) return { text: 'GitHub connection unavailable' }
  const detail = request.operation + ' ' + request.repository
  if (!item.allowed || item.revoked_at || item.kind !== 'github_app') {
    await audit(db, 'denied', request.connection, agent, request.operation)
    return { text: 'GitHub connection unavailable' }
  }
  let failureDetail: string = request.operation
  try {
    const connection = githubConnection.parse(JSON.parse(unseal(key, request.connection, item.kind, item.sealed)))
    if (!connection.repositories.includes(request.repository)) {
      await audit(db, 'denied', request.connection, agent, request.operation)
      return { text: 'Repository outside the connection grant' }
    }
    failureDetail = detail
    const limit = AbortSignal.any([signal, AbortSignal.timeout(15000)])
    const github = await resolvedGitHubApp(connection, limit)
    const text = await githubRead(github, request, limit)
    const pull = request.operation === 'track_pull_request'
      ? { ...pullSummary.parse(JSON.parse(text)), repository: request.repository, connection: request.connection }
      : undefined
    await audit(db, 'used', request.connection, agent, detail)
    return { text, pull }
  } catch {
    await audit(db, 'failed', request.connection, agent, failureDetail)
    return { text: 'GitHub request failed. Check the installation and its permissions.' }
  }
}


export async function slackConnections(agent: string) {
  if (!key) return []
  const { rows } = await db.query<{ id: string; name: string; channels: string[]; messages: boolean }>(`
    SELECT c.id, c.name, c.metadata -> 'channels' AS channels, COALESCE(c.metadata -> 'messages', 'false'::jsonb) AS messages
    FROM vault_credentials c JOIN vault_grants g ON g.credential_id = c.id
    WHERE c.kind = 'slack_bot' AND c.revoked_at IS NULL AND g.agent_id = $1
  `, [agent])
  return rows
}

export async function enabledSlackNotifications(agent: string) {
  if (!key) return []
  const { rows } = await db.query<{ id: string; name: string; channels: string[] }>(`
    SELECT c.id,c.name,c.metadata -> 'channels' AS channels FROM vault_credentials c
    JOIN vault_grants g ON g.credential_id = c.id
    WHERE c.kind = 'slack_bot' AND c.revoked_at IS NULL AND g.agent_id = $1
      AND c.metadata -> 'notifications' = 'true'::jsonb
  `, [agent])
  return rows
}

export async function grantedSlack(id: string, agent: string, channel: string, operation: 'history' | 'notification' | 'message' | 'reply' | 'reaction' | 'attachment'): Promise<SlackConnection | undefined> {
  if (!key) return
  const { rows: [record] } = await db.query<{ sealed: Buffer; allowed: boolean }>(`
    SELECT c.sealed, (g.agent_id IS NOT NULL AND c.revoked_at IS NULL) AS allowed
    FROM vault_credentials c LEFT JOIN vault_grants g ON g.credential_id = c.id AND g.agent_id = $2
    WHERE c.id = $1 AND c.kind = 'slack_bot'
  `, [id, agent])
  if (!record) return
  if (record.allowed) {
    const connection = slackConnection.parse(JSON.parse(unseal(key, id, 'slack_bot', record.sealed)))
    if (connection.channels.includes(channel) && (operation !== 'notification' || connection.notifications) && (operation !== 'message' || connection.messages)) return connection
  }
  await auditSlack('denied', id, agent, channel, operation)
}

export async function auditSlack(action: string, id: string, agent: string, channel: string, operation: 'history' | 'notification' | 'message' | 'reply' | 'reaction' | 'attachment') {
  await audit(db, action, id, agent, action === 'denied' ? operation : operation + ' ' + channel)
}

export async function useSlack(agent: string, input: unknown, signal: AbortSignal) {
  const args = slackRequest.safeParse(input)
  if (!args.success) return { text: 'Slack requires a granted connection and channel' }
  const { connection, channel } = args.data
  const allowed = await grantedSlack(connection, agent, channel, 'history')
  if (!allowed) return { text: 'Slack connection unavailable' }
  try {
    const text = await slackHistory(allowed, channel, AbortSignal.any([signal, AbortSignal.timeout(15000)]))
    await auditSlack('used', connection, agent, channel, 'history')
    return { text }
  } catch {
    await auditSlack('failed', connection, agent, channel, 'history')
    return { text: 'Slack request failed. Check token scopes and channel membership.' }
  }
}

export async function mcpConnections(agent: string) {
  if (!key) return []
  const { rows } = await db.query<{ id: string; name: string; tool: string; inputSchema: Record<string, unknown> }>(`
    SELECT c.id, c.name, c.metadata ->> 'tool' AS tool, c.metadata -> 'inputSchema' AS "inputSchema"
    FROM vault_credentials c JOIN vault_grants g ON g.credential_id = c.id
    WHERE c.kind = 'mcp' AND c.revoked_at IS NULL AND g.agent_id = $1
  `, [agent])
  return rows
}

export async function useMCP(agent: string, input: unknown, signal: AbortSignal) {
  const args = mcpRequest.safeParse(input)
  if (!key || !args.success) return { text: 'Select a granted MCP tool and supply a JSON object for its arguments' }
  const { connection, arguments_json } = args.data
  let values: unknown
  try { values = JSON.parse(arguments_json) } catch { return { text: 'MCP arguments must be a JSON object' } }
  if (!values || typeof values !== 'object' || Array.isArray(values)) return { text: 'MCP arguments must be a JSON object' }
  const { rows: [record] } = await db.query<{ sealed: Buffer; allowed: boolean }>(`
    SELECT c.sealed, (g.agent_id IS NOT NULL AND c.revoked_at IS NULL) AS allowed
    FROM vault_credentials c LEFT JOIN vault_grants g ON g.credential_id = c.id AND g.agent_id = $2
    WHERE c.id = $1 AND c.kind = 'mcp'
  `, [connection, agent])
  if (!record) return { text: 'MCP tool unavailable' }
  if (!record.allowed) {
    await audit(db, 'denied', connection, agent)
    return { text: 'MCP tool unavailable' }
  }
  try {
    const server = mcpRegistration.parse(JSON.parse(unseal(key, connection, 'mcp', record.sealed)))
    const text = await invokeMCP(server, values as Record<string, unknown>, AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
    await audit(db, 'used', connection, agent, server.tool)
    return { text }
  } catch (error) {
    await audit(db, 'failed', connection, agent)
    return { text: error instanceof MCPChanged ? error.message : 'MCP call failed or was rejected. Check the approved schema and server.' }
  }
}
