import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { PoolClient } from 'pg'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import staticFiles from '@fastify/static'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import { db, migrate, transaction } from './db.ts'
import { openborgVersion } from './version.ts'
import { confirmAgentName, finishAgentDeletion, requestAgentDeletion } from './delete-agent.ts'
import { clipboardRequest, clipboardText } from './clipboard.ts'
import { continuePrompt, notStopped, stoppedTask, taskLimitDefaults, taskLimits } from './task-limits.ts'
import { agentMemory, changeComputer, computersOn, idleMinutes, idleStopSetting, memoryAmount, sharedFolderSwitch, systemLoad } from './computer.ts'
import { teamworkRoutes } from './teamwork.ts'
import { agentName } from './agent-name.ts'
import { backupRoutes } from './backup.ts'
import { mcpAccessRoutes } from './mcp-access.ts'
import { runEventRoutes } from './run-events.ts'
import { passkeys } from './passkeys.ts'
import { billing } from './billing.ts'
import { approvalKind, approvalTables } from './write-approvals.ts'
import { googleAuthorization, googleCallback } from './google-oauth.ts'
import { vault } from './vault.ts'
import { githubActivityRoutes } from './github-activity.ts'
import { automations } from './automations.ts'
import { defaultModel, providerIds, type Provider } from './providers.ts'
import { runtime, RuntimeError, runtimeAuthorization, runtimeWs } from './runtime.ts'
import { fileFolder, maxWorkspaceBytes, maxWorkspaceRequest, sharedAccess, sharedAccessSql, sharedFolderOn, workspaceName, workspaceUpload, type SharedAccess } from './workspace-files.ts'
import { readCatalog, requestCatalogRefresh } from './catalog-store.ts'
import { desktopDownloads } from './desktop-downloads.ts'
import { slackRoutes } from './slack-events.ts'
import { slackWorkspaceRoutes } from './slack-workspaces.ts'
import { keyManager, managedSettings, sharedKeys, SharedKeysError } from './managed-cloud.ts'
import { failureText, logChanged, logCleared, logFolder, logService, readSystemLog, sparing, systemLog } from './system-log.ts'

// Node runs as the container's first process, which takes no signal it has not asked for, so a stop is answered here.
logService('api', () => process.exit(0))
const app = Fastify({ bodyLimit: 32 * 1024 })
const publicOrigin = new URL(process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080').origin
const ownerPassword = process.env.OPENBORG_PASSWORD
if (!ownerPassword || ownerPassword.length < 16) throw new Error('Set OPENBORG_PASSWORD to at least 16 characters')
if (!publicOrigin.startsWith('https:') && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(publicOrigin)) {
  throw new Error('HTTPS is required outside localhost')
}
const managed = managedSettings()
const authHash = (value: string) => createHash('sha256').update(value).digest('hex')
const passwordHash = authHash(ownerPassword)
const sessionDigest = (value: string) => authHash(value + ':' + passwordHash)
const maxAge = 12 * 60 * 60
const sessionSockets = new Map<string, Set<Duplex>>()
const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 })
const cookieOptions = '; Path=/; HttpOnly; SameSite=Strict' + (publicOrigin.startsWith('https:') ? '; Secure' : '')

const hashSession = (header?: string) => {
  const value = /(?:^|;\s*)openborg_session=([0-9a-f]{64})(?:;|$)/.exec(header ?? '')?.[1]
  return value && sessionDigest(value)
}
async function sessionExpiry(hash: string | undefined) {
  if (!hash) return
  const { rows } = await db.query('SELECT expires_at FROM owner_sessions WHERE token_hash = $1 AND expires_at > now()', [hash])
  if (rows[0]) return new Date(rows[0].expires_at).getTime()
}
const modelSettings = {
  provider: z.enum(providerIds).default('anthropic'),
  model: z.string().trim().max(100).regex(/^[a-zA-Z0-9_.:/-]*$/).default(''),
}

function resolveModel(provider: Provider, model: string) {
  if (model.includes('/') && provider !== 'compatible' && provider !== 'openrouter') throw new RuntimeError(400, 'Enter a model ID without a path')
  const selected = model || defaultModel(provider)
  if (!selected) throw new RuntimeError(400, 'Enter a model ID for your compatible endpoint')
  return selected
}

async function getAgent(value: string, client?: PoolClient) {
  const id = z.uuid().parse(value)
  const { rows } = await (client ?? db).query<{
    id: string; name: string; resolution: string; provider: Provider; model: string; browser_profile: string
    // shared_folder is what the agent's computer gets, which is nothing while the folder is off for all agents.
    // shared_setting is what the owner chose for this agent.
    shared_folder: SharedAccess; shared_setting: SharedAccess; shared_enabled: boolean; computer_memory_mb: number | null
    work_paused: boolean; halt_state: 'enabled' | 'stopping' | 'halted' | 'deleting'
  }>(`SELECT id, name, resolution, provider, model, browser_profile, ${sharedAccessSql} AS shared_folder, shared_folder AS shared_setting,
    ${sharedFolderOn} AS shared_enabled, computer_memory_mb, halt_state, work_paused FROM agents WHERE id = $1` + (client ? ' FOR UPDATE' : ''), [id])
  if (!rows[0]) throw new RuntimeError(404, 'Agent not found')
  return rows[0]
}

async function lockAgent<T>(id: string, action: (agent: Awaited<ReturnType<typeof getAgent>>, client: PoolClient) => Promise<T>) {
  return transaction(async client => action(await getAgent(id, client), client))
}

function requireEnabled(agent: Awaited<ReturnType<typeof getAgent>>) {
  if (agent.halt_state !== 'enabled') throw new RuntimeError(409, 'Resume the agent before starting work')
}

async function finishStop(agentId: string) {
  return lockAgent(agentId, async ({ id, halt_state }, client) => {
    if (halt_state !== 'stopping') return { haltState: halt_state }
    await runtime('/agents/' + id + '/halt', 'POST', {})
    await client.query("UPDATE agents SET halt_state = 'halted' WHERE id = $1", [id])
    return { haltState: 'halted' }
  })
}

async function recoverLifecycleChanges() {
  for (;;) {
    await sleep(5000, undefined, { ref: false })
    try {
      const { rows } = await db.query<{ id: string; halt_state: string }>("SELECT id,halt_state FROM agents WHERE halt_state IN ('stopping','deleting')")
      await Promise.all(rows.map(async ({ id, halt_state }) => {
        try {
          if (halt_state === 'deleting') await finishAgentDeletion(id)
          else await finishStop(id)
          logCleared('lifecycle:' + id)
        } catch (failure) {
          // The workspace shows this agent's computer as starting until the operation goes through.
          if (logChanged('lifecycle:' + id, halt_state)) {
            systemLog('warn', halt_state === 'deleting' ? 'agent.delete-delayed' : 'agent.stop-delayed', { agent: id, message: failureText(failure) })
          }
        }
      }))
      logCleared('lifecycle')
    } catch (failure) {
      if (logChanged('lifecycle', 'failed')) systemLog('error', 'agent.lifecycle-check-failed', { message: failureText(failure) })
    }
  }
}

app.setErrorHandler((err, request, reply) => {
  if (err instanceof z.ZodError) return reply.code(400).send({ error: err.issues[0].message })
  if (err instanceof RuntimeError) return reply.code(err.status).send({ error: err.message })
  const error = err as { code?: string; statusCode?: number }
  if (error.statusCode && error.statusCode < 500) return reply.code(error.statusCode).send({ error: 'Invalid request' })
  systemLog('error', 'request.failed', { method: request.method, route: request.routeOptions.url, code: error.code, message: failureText(err) })
  return reply.code(500).send({ error: 'Request failed' })
})
// The owner's sign-ins and requests, by route. What a request carried is never written down.
const signIns: Record<string, string> = { '/api/login': 'password', '/api/passkeys/auth/finish': 'passkey' }
const signedIn = new WeakSet<object>()
// Anyone who can reach the sign-in page can fail to sign in. A few failures a minute are written one by one and
// the rest are not, so that they cannot use up the day's file and hide the owner's own sign-ins and requests.
function signInFailed(method: string, status: number) {
  const written = sparing('sign-in')
  if (written) {
    systemLog('warn', 'owner.sign-in-failed', written === true ? { method, status }
      : { message: 'More sign-ins failed in this minute. They are not written one by one.' })
  }
}
// Recorded when the answer is decided, not when it has been read. Fastify reports a finished response only after
// the whole reply was written, so a client that hung up as soon as it had sent a change left no entry for it.
app.addHook('onSend', async (request, reply, payload) => {
  recordRequest(request, reply)
  return payload
})
function recordRequest(request: FastifyRequest, reply: FastifyReply) {
  const route = request.routeOptions.url
  const status = reply.statusCode
  if (route && signIns[route]) return status < 400 ? systemLog('info', 'owner.signed-in', { method: signIns[route] }) : signInFailed(signIns[route], status)
  // Requests from someone who is not signed in change nothing and are not the owner's, so they are not written.
  if (!route || !signedIn.has(request)) return
  if (route === '/api/logout') return systemLog('info', 'owner.signed-out')
  // Reading is not recorded, except taking a copy of an agent or of the settings out of the installation.
  if ((request.method === 'GET' || request.method === 'HEAD') && !route.endsWith('/export')) return
  systemLog(status < 400 ? 'info' : 'warn', 'api.request', {
    method: request.method, route, status, agent: route.startsWith('/api/agents/:id') ? (request.params as { id?: string }).id : undefined,
  })
}
app.addHook('onRequest', async (request, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff').header('X-Frame-Options', 'DENY')
    .header('X-Robots-Tag', 'noindex, nofollow')
    .header('Referrer-Policy', 'no-referrer')
    .header('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self' " + publicOrigin.replace(/^http/, 'ws') + "; worker-src 'self' blob:; frame-ancestors 'none'")
  const path = request.url.split('?')[0]
  if (path === '/mcp') {
    reply.header('Cache-Control', 'no-store')
    if (request.headers.origin && request.headers.origin !== publicOrigin) return reply.code(403).send({ error: 'Request origin rejected' })
    return
  }
  if (!path.startsWith('/api/')) return
  reply.header('Cache-Control', 'no-store')
  if (request.method === 'POST' && (/^\/api\/slack\/events(?:\/[0-9a-f-]{36})?$/.test(path) || /^\/api\/hooks\/[0-9a-f-]+$/.test(path))) return
  if (request.method !== 'GET' && request.headers.origin !== publicOrigin) {
    return reply.code(403).send({ error: 'Request origin rejected' })
  }
  if (publicPaths.has(path)) return
  if (!await sessionExpiry(hashSession(request.headers.cookie))) return reply.code(401).send({ error: 'Sign in required' })
  signedIn.add(request)
})

const publicPaths = new Set(['/api/login', '/api/passkeys/auth/start', '/api/passkeys/auth/finish', googleCallback])

app.post('/api/login', async (request, reply) => {
  const { password } = z.object({ password: z.string().max(1000) }).parse(request.body)
  // shortcut: a single-owner login needs only a process-wide delay until remote multi-user accounts are added.
  await new Promise(resolve => setTimeout(resolve, 300))
  if (!timingSafeEqual(Buffer.from(passwordHash), Buffer.from(authHash(password)))) {
    return reply.code(401).send({ error: 'Invalid password' })
  }
  return issueSession(reply)
})
async function issueSession(reply: FastifyReply) {
  const bearer = randomBytes(32).toString('hex')
  await db.query('DELETE FROM owner_sessions WHERE expires_at <= now()')
  await db.query("INSERT INTO owner_sessions VALUES ($1, now() + interval '12 hours')", [sessionDigest(bearer)])
  return reply.header('Set-Cookie', 'openborg_session=' + bearer + cookieOptions + '; Max-Age=' + maxAge).send({ signedIn: true })
}
mcpAccessRoutes(app, publicOrigin)
runEventRoutes(app, { hash: hashSession, expiry: sessionExpiry, sockets: sessionSockets })
passkeys(app, publicOrigin, hashSession, issueSession)
billing(app)
backupRoutes(app)
vault(app, googleAuthorization(app, publicOrigin, hashSession))
automations(app)
githubActivityRoutes(app)
slackWorkspaceRoutes(app)
slackRoutes(app)
app.post('/api/logout', async (request, reply) => {
  const hash = hashSession(request.headers.cookie)
  await db.query('DELETE FROM owner_sessions WHERE token_hash = $1', [hash])
  if (hash) for (const socket of sessionSockets.get(hash) ?? []) socket.destroy()
  return reply.header('Set-Cookie', 'openborg_session=' + cookieOptions + '; Max-Age=0').code(204).send()
})
app.get('/health', async () => {
  await db.query('SELECT 1')
  return { ready: true, version: openborgVersion }
})
app.get('/api/system-log', async request => readSystemLog(logFolder, z.object({
  query: z.string().max(200).default(''),
  agent: z.union([z.literal(''), z.uuid()]).default(''),
  problems: z.enum(['', '1']).default('').transform(Boolean),
  before: z.union([z.literal(''), z.iso.datetime()]).default(''),
}).parse(request.query)))

teamworkRoutes(app)

app.get('/api/agents', async () => {
  const result = await db.query("SELECT id, name, provider, model, resolution FROM agents WHERE halt_state<>'deleting' ORDER BY created_at")
  return result.rows
})
app.get('/api/usage', () => systemLoad())
app.get('/api/agents/activity', async () => {
  const { rows } = await db.query<{ agent_id: string }>(
    "SELECT agent_id FROM runs WHERE status='running' AND NOT cancel_requested",
  )
  return { working: rows.map(run => run.agent_id) }
})
const catalogProvider = z.enum(providerIds)
app.get('/api/desktop-downloads', () => desktopDownloads())
app.get<{ Params: { provider: string } }>('/api/model-catalog/:provider', request =>
  readCatalog(catalogProvider.parse(request.params.provider)))
app.post<{ Params: { provider: string } }>('/api/model-catalog/:provider/refresh', request =>
  requestCatalogRefresh(catalogProvider.parse(request.params.provider)))
// Files are in the agent's own workspace, or in the shared folder when the owner gave it to this agent. The runtime
// manager checks again what the agent's computer really has.
function fileQuery(agent: Awaited<ReturnType<typeof getAgent>>, source: unknown, writing = false) {
  const { folder } = z.object({ folder: fileFolder }).parse(source)
  if (folder === 'workspace') return ''
  if (!agent.shared_enabled) throw new RuntimeError(409, 'The shared folder is turned off for all agents. Turn it on under Settings first')
  if (agent.shared_folder === 'off') throw new RuntimeError(409, 'Give this agent the shared folder in its settings first')
  if (writing && agent.shared_folder !== 'write') throw new RuntimeError(403, 'This agent can read the shared folder but not change it')
  return '?folder=shared'
}
app.get<{ Params: { id: string } }>('/api/agents/:id/files', async request => {
  const agent = await getAgent(request.params.id)
  requireEnabled(agent)
  return runtime('/agents/' + agent.id + '/files' + fileQuery(agent, request.query))
})
app.get<{ Params: { id: string; name: string } }>('/api/agents/:id/files/:name', async (request, reply) => {
  const agent = await getAgent(request.params.id)
  requireEnabled(agent)
  const name = workspaceName.parse(request.params.name)
  const result = await runtime<{ data: string }>('/agents/' + agent.id + '/files/' + encodeURIComponent(name) + fileQuery(agent, request.query))
  const content = Buffer.from(result.data, 'base64')
  if (content.byteLength > maxWorkspaceBytes) throw new RuntimeError(413, 'This file is larger than 4 MiB')
  return reply.header('Content-Disposition', 'attachment; filename="' + name + '"')
    .type('application/octet-stream').send(content)
})
app.post<{ Params: { id: string } }>('/api/agents/:id/files', { bodyLimit: maxWorkspaceRequest }, async (request, reply) => {
  const agent = await getAgent(request.params.id)
  requireEnabled(agent)
  const upload = workspaceUpload.parse(request.body)
  fileQuery(agent, upload, true)
  return reply.code(201).send(await runtime('/agents/' + agent.id + '/files', 'POST', upload))
})
app.post('/api/agents', async (request, reply) => {
  const { name, instructions, model, provider, resolution } = z.object({
    name: agentName,
    instructions: z.string().max(4000).default(''),
    ...modelSettings,
    resolution: z.enum(['1280x800', '1600x900', '1920x1080']).default('1280x800'),
  }).parse(request.body)
  const result = await db.query(
    'INSERT INTO agents (id, name, instructions, provider, model, resolution) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id,name,provider,model,resolution',
    [randomUUID(), name, instructions, provider, resolveModel(provider, model), resolution],
  )
  if (computersOn()) void startComputer(result.rows[0].id)
  return reply.code(201).send(result.rows[0])
})
app.delete<{ Params: { id: string } }>('/api/agents/:id', async (request, reply) => {
  const { confirm_name } = z.object({ confirm_name: confirmAgentName }).parse(request.body)
  const id = z.uuid().parse(request.params.id)
  const result = await transaction(client => requestAgentDeletion(client, id, confirm_name))
  return reply.code(202).send(result)
})
app.post<{ Params: { id: string } }>('/api/agents/:id/name', async request => {
  const id = z.uuid().parse(request.params.id)
  const { name } = z.object({ name: agentName }).parse(request.body)
  const { rows: [agent] } = await db.query(
    'UPDATE agents SET name=$2 WHERE id=$1 RETURNING id,name,provider,model,resolution', [id, name],
  )
  if (!agent) throw new RuntimeError(404, 'Agent not found')
  return agent
})
app.post<{ Params: { id: string; run: string } }>('/api/agents/:id/runs/:run/name', async request => {
  const run = z.uuid().parse(request.params.run)
  const { decision } = z.object({ decision: z.enum(['allowed','denied']) }).parse(request.body)
  return lockAgent(request.params.id, async (agent, client) => {
    const { rows: [proposal] } = await client.query<{ name: string }>(`
      UPDATE agent_rename_proposals p SET status=$3 FROM (
        SELECT id FROM runs WHERE id=$1 AND agent_id=$2 AND status IN ('running','completed') AND NOT cancel_requested FOR UPDATE
      ) r
      WHERE p.run_id=r.id AND p.status='pending' AND ($3='denied' OR p.original=$4) RETURNING p.name
    `, [run, agent.id, decision, agent.name])
    if (!proposal) throw new RuntimeError(409, 'This name proposal is no longer current')
    if (decision === 'denied') return agent
    const { rows: [updated] } = await client.query(
      'UPDATE agents SET name=$2 WHERE id=$1 RETURNING id,name,provider,model,resolution', [agent.id, proposal.name],
    )
    return updated
  })
})
app.post<{ Params: { id: string } }>('/api/agents/:id/model', async request => {
  const { id } = await getAgent(request.params.id)
  const { provider, model } = z.object(modelSettings).parse(request.body)
  const result = await db.query(
    'UPDATE agents SET provider = $2, model = $3 WHERE id = $1 RETURNING id,name,provider,model,resolution',
    [id, provider, resolveModel(provider, model)],
  )
  return result.rows[0]
})
// The server defaults come from the environment. An agent's own value replaces one, and zero turns that limit off.
const limitDefaults = taskLimitDefaults(process.env)
const agentLimit = (most: number) => z.number().int().min(0).max(most).nullable()
async function agentLimits(value: string, change?: unknown) {
  const { id } = await getAgent(value)
  const { turns, minutes } = change === undefined ? {} : z.object({
    turns: agentLimit(taskLimits.turns.most), minutes: agentLimit(taskLimits.minutes.most),
  }).parse(change)
  const { rows: [limits] } = await db.query<{ turns: number | null; minutes: number | null }>(change === undefined
    ? 'SELECT max_task_turns AS turns, max_task_minutes AS minutes FROM agents WHERE id=$1'
    : 'UPDATE agents SET max_task_turns=$2, max_task_minutes=$3 WHERE id=$1 RETURNING max_task_turns AS turns, max_task_minutes AS minutes',
  change === undefined ? [id] : [id, turns, minutes])
  return { ...limits, defaults: limitDefaults }
}
// The shared folder is one folder of the installation. Each agent has none of it, may read it, or may change it. A
// computer gets the folder when it is created, so the setting changes only while the computer is stopped and no
// work waits for it: then no running computer has more than its setting says.
app.get<{ Params: { id: string } }>('/api/agents/:id/shared-folder', async request => {
  const agent = await getAgent(request.params.id)
  return { access: agent.shared_setting, enabled: agent.shared_enabled }
})
app.post<{ Params: { id: string } }>('/api/agents/:id/shared-folder', async request => {
  const { access } = z.object({ access: sharedAccess }).parse(request.body)
  return lockAgent(request.params.id, async ({ id, shared_setting }, client) => {
    if (access === shared_setting) return { access }
    const status = await runtime<{ status: string }>('/agents/' + id)
    if (status.status !== 'stopped') throw new RuntimeError(409, 'Stop the computer before changing its shared folder')
    const active = await client.query("SELECT id FROM runs WHERE agent_id = $1 AND status IN ('queued','running')", [id])
    if (active.rowCount) throw new RuntimeError(409, 'Cancel pending work before changing the shared folder')
    await client.query('UPDATE agents SET shared_folder = $2 WHERE id = $1', [id, access])
    return { access }
  })
})
// An agent's computer gets the installation's amount of memory unless the owner chooses one for it. The owner who
// sees a computer almost full gives it more, and the computer has it without starting again.
app.get<{ Params: { id: string } }>('/api/agents/:id/memory', async request => agentMemory((await getAgent(request.params.id)).id))
app.post<{ Params: { id: string } }>('/api/agents/:id/memory', async request => {
  const change = z.object({ megabytes: memoryAmount }).parse(request.body)
  return lockAgent(request.params.id, ({ id }, client) => agentMemory(id, change, client))
})
app.get('/api/shared-folder', () => sharedFolderSwitch())
app.post('/api/shared-folder', request => sharedFolderSwitch(z.object({ enabled: z.boolean() }).parse(request.body).enabled))
app.get('/api/computer-idle-stop', () => idleStopSetting())
app.post('/api/computer-idle-stop', request => idleStopSetting(z.object({ minutes: idleMinutes }).parse(request.body).minutes))
app.get<{ Params: { id: string } }>('/api/agents/:id/limits', request => agentLimits(request.params.id))
app.post<{ Params: { id: string } }>('/api/agents/:id/limits', request => agentLimits(request.params.id, request.body))
async function cloudKeys(value: string, change?: { key: string; remove: boolean }) {
  const { id } = await getAgent(value)
  if (!managed) throw new RuntimeError(404, 'Shared keys are not configured')
  try {
    return await sharedKeys(managed, id, change)
  } catch (failure) {
    if (failure instanceof SharedKeysError) throw new RuntimeError(failure.status, failure.message)
    throw failure
  }
}
app.get('/api/managed', () => ({ sharedKeys: !!managed, keyManager: keyManager() }))
app.get<{ Params: { id: string } }>('/api/agents/:id/cloud-keys', request => cloudKeys(request.params.id))
app.post<{ Params: { id: string } }>('/api/agents/:id/cloud-keys', request =>
  cloudKeys(request.params.id, z.object({ key: z.uuid(), remove: z.boolean() }).parse(request.body)))
app.get<{ Params: { id: string } }>('/api/agents/:id/profiles', async request => {
  const { id, browser_profile } = await getAgent(request.params.id)
  const { rows } = await db.query('SELECT id, name FROM browser_profiles WHERE agent_id = $1 ORDER BY created_at', [id])
  return { active: browser_profile, profiles: [{ id: 'default', name: 'Default' }, ...rows] }
})
app.post<{ Params: { id: string } }>('/api/agents/:id/profiles', async (request, reply) => {
  const { id } = await getAgent(request.params.id)
  const { name } = z.object({ name: z.string().trim().min(1).max(40).refine(value => value.toLowerCase() !== 'default', 'Default is reserved') }).parse(request.body)
  try {
    const { rows } = await db.query('INSERT INTO browser_profiles (id, agent_id, name) VALUES ($1,$2,$3) RETURNING id,name', [randomUUID(), id, name])
    return reply.code(201).send(rows[0])
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new RuntimeError(409, 'A browser profile already has that name')
    throw error
  }
})
app.post<{ Params: { id: string } }>('/api/agents/:id/profile', async request => {
  const { profile } = z.object({ profile: z.union([z.literal('default'), z.uuid()]) }).parse(request.body)
  return lockAgent(request.params.id, async ({ id }, client) => {
    if (profile !== 'default') {
      const result = await client.query('SELECT id FROM browser_profiles WHERE agent_id = $1 AND id = $2', [id, profile])
      if (!result.rowCount) throw new RuntimeError(404, 'Browser profile not found')
    }
    const status = await runtime<{ status: string }>('/agents/' + id)
    if (status.status !== 'stopped') throw new RuntimeError(409, 'Stop the computer before switching browser profiles')
    const active = await client.query("SELECT id FROM runs WHERE agent_id = $1 AND status IN ('queued','running')", [id])
    if (active.rowCount) throw new RuntimeError(409, 'Cancel pending work before switching browser profiles')
    await client.query('UPDATE agents SET browser_profile = $2 WHERE id = $1', [id, profile])
    return { active: profile }
  })
})
app.get<{ Params: { id: string } }>('/api/agents/:id/computer', async request => {
  const agent = await getAgent(request.params.id)
  if (agent.halt_state !== 'enabled') {
    return { status: agent.halt_state === 'halted' ? 'stopped' : 'starting', ownerControl: false, haltState: agent.halt_state, workPaused: agent.work_paused }
  }
  const computer = await runtime<{ status: string; ownerControl: boolean }>('/agents/' + agent.id)
  return { ...computer, haltState: agent.halt_state, workPaused: agent.work_paused }
})
app.post<{ Params: { id: string } }>('/api/agents/:id/computer', async request => {
  const body = z.object({ action: z.enum(['start', 'stop', 'restart']) }).parse(request.body)
  return lockAgent(request.params.id, (agent, client) => changeComputer(agent, body.action, client))
})
// Dismisses the workspace's notice that the computer started again by itself, on every device at once.
app.delete<{ Params: { id: string } }>('/api/agents/:id/computer/restarted', async request => {
  const agent = await getAgent(request.params.id)
  return runtime('/agents/' + agent.id + '/restarted', 'DELETE')
})
app.post<{ Params: { id: string } }>('/api/agents/:id/work-pause', async request => {
  const { paused } = z.object({ paused: z.boolean() }).parse(request.body)
  return lockAgent(request.params.id, async (agent, client) => {
    await client.query('UPDATE agents SET work_paused=$2 WHERE id=$1', [agent.id, paused])
    return { workPaused: paused }
  })
})
app.post<{ Params: { id: string } }>('/api/agents/:id/halt', async request => {
  await lockAgent(request.params.id, async ({ id, halt_state }, client) => {
    if (halt_state !== 'enabled') return
    await client.query("UPDATE agents SET halt_state = 'stopping' WHERE id = $1", [id])
    await client.query(`
      UPDATE runs SET cancel_requested = true,
        finished_at = CASE WHEN status = 'queued' THEN now() ELSE finished_at END,
        status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END
      WHERE agent_id = $1 AND status IN ('queued','running')
    `, [id])
  })
  return finishStop(request.params.id)
})
app.post<{ Params: { id: string } }>('/api/agents/:id/resume', async request => {
  return lockAgent(request.params.id, async ({ id, halt_state }, client) => {
    if (halt_state === 'deleting') throw new RuntimeError(409, 'Agent deletion is in progress')
    if (halt_state === 'stopping') throw new RuntimeError(409, 'Wait for the computer to stop')
    if (halt_state === 'enabled') return { haltState: halt_state }
    const active = await client.query("SELECT id FROM runs WHERE agent_id = $1 AND status IN ('queued','running')", [id])
    if (active.rowCount) throw new RuntimeError(409, 'Wait for the active run to finish cancelling')
    await runtime('/agents/' + id + '/resume', 'POST', {})
    await client.query("UPDATE agents SET halt_state = 'enabled' WHERE id = $1", [id])
    return { haltState: 'enabled' }
  })
})
app.post<{ Params: { id: string } }>('/api/agents/:id/takeover', async request => {
  const id = await lockAgent(request.params.id, async (agent, client) => {
    requireEnabled(agent)
    await client.query("UPDATE runs SET status = 'cancelled', finished_at = now() WHERE agent_id = $1 AND status = 'queued'", [agent.id])
    await client.query("UPDATE runs SET cancel_requested = true WHERE agent_id = $1 AND status = 'running'", [agent.id])
    return agent.id
  })
  return runtime('/agents/' + id + '/lease', 'POST', { mode: 'owner' })
})
app.post<{ Params: { id: string } }>('/api/agents/:id/release', async (request, reply) => {
  const { id } = await getAgent(request.params.id)
  const { key } = z.object({ key: z.uuid() }).parse(request.body)
  await runtime('/agents/' + id + '/lease/' + key, 'DELETE')
  return reply.code(204).send()
})
// The desktop clipboard is available to the session that holds keyboard and mouse control.
app.post<{ Params: { id: string } }>('/api/agents/:id/clipboard/read', async request => {
  const agent = await getAgent(request.params.id)
  requireEnabled(agent)
  const { key } = z.object({ key: z.uuid() }).parse(request.body)
  return runtime<{ text: string }>('/agents/' + agent.id + '/clipboard/' + key)
})
app.post<{ Params: { id: string } }>('/api/agents/:id/clipboard', { bodyLimit: clipboardRequest }, async (request, reply) => {
  const agent = await getAgent(request.params.id)
  requireEnabled(agent)
  const { key, text } = z.object({ key: z.uuid(), text: clipboardText }).parse(request.body)
  await runtime('/agents/' + agent.id + '/clipboard/' + key, 'PUT', { text })
  return reply.code(204).send()
})
app.get<{ Params: { id: string } }>('/api/agents/:id/runs', async request => {
  const { id } = await getAgent(request.params.id)
  const { before } = z.object({ before: z.uuid().optional() }).parse(request.query)
  const result = await db.query(`
    SELECT r.id, r.prompt, r.output, r.activity, r.status, r.error, r.limit_reached, r.checklist, r.question, r.created_at, r.finished_at, r.cancel_requested,
      r.routine_proposal, k.name AS mcp_source, sender.name AS agent_source,
      COALESCE(p.name, 'Default') AS profile, v.reason AS review_reason, r.reviewed_at,
      CASE WHEN rn.run_id IS NOT NULL THEN jsonb_build_object('name',rn.name,'original',rn.original,'status',rn.status) END AS rename_proposal,
      e.user_id AS slack_user, CASE WHEN e.run_id IS NOT NULL OR n.shared_conversation IS NOT NULL THEN CASE WHEN n.state='sent' AND n.starter_ts IS NOT NULL AND NOT n.conversation_finished
        THEN 'working' ELSE n.state END END AS slack_reply,
      CASE WHEN a.run_id IS NOT NULL THEN jsonb_build_object('channel',a.channel,'message',a.message,
        'connection',c.name,'status',a.status) END AS approval,
      CASE WHEN w.run_id IS NOT NULL THEN jsonb_build_object('resource',w.resource,'rows',w.cells,
        'connection',g.name,'status',w.status) END AS sheet_approval
    FROM runs r LEFT JOIN slack_approvals a ON a.run_id=r.id LEFT JOIN vault_credentials c ON c.id=a.credential_id
    LEFT JOIN sheets_approvals w ON w.run_id=r.id LEFT JOIN vault_credentials g ON g.id=w.credential_id
    LEFT JOIN run_reviews v ON v.id=r.id
    LEFT JOIN agent_rename_proposals rn ON rn.run_id=r.id
    LEFT JOIN mcp_access_keys k ON k.id=r.mcp_key_id
    LEFT JOIN teamwork_activity t ON t.child_run=r.id LEFT JOIN agents sender ON sender.id=t.sender
    LEFT JOIN browser_profiles p ON p.id::text = r.browser_profile AND p.agent_id = r.agent_id
    LEFT JOIN slack_events e ON e.run_id=r.id LEFT JOIN notification_outbox n ON n.run_id=r.id
    WHERE r.agent_id=$1 AND ($2::uuid IS NULL OR (r.created_at,r.id)<(
      SELECT created_at,id FROM runs WHERE agent_id=$1 AND id=$2
    )) ORDER BY r.created_at DESC,r.id DESC LIMIT 40
  `, [id, before ?? null])
  return result.rows.reverse()
})
app.post<{ Params: { id: string } }>('/api/agents/:id/runs', async (request, reply) => {
  // A task is a prompt, or the continuation of the latest task when that one stopped at a limit.
  const task = z.union([z.object({ prompt: z.string().trim().min(1).max(10000) }), z.object({ continues: z.uuid() })]).parse(request.body)
  const run = await lockAgent(request.params.id, async (agent, client) => {
    requireEnabled(agent)
    if (agent.work_paused) throw new RuntimeError(409, 'Resume work before sending a task')
    const { id, provider, model, browser_profile } = agent
    const continues = 'continues' in task ? task.continues : null
    if (continues && await stoppedTask(client, id) !== continues) throw new RuntimeError(409, notStopped)
    const computer = await runtime<{ status: string; ownerControl: boolean }>('/agents/' + id)
    if (computer.status !== 'running' || computer.ownerControl) throw new RuntimeError(409, 'Start the computer and release takeover before running a task')
    try {
      const result = await client.query(
        `INSERT INTO runs (id, agent_id, prompt, status, provider, model, browser_profile, continues, shared_conversation) VALUES ($1,$2,$3,'queued',$4,$5,$6,$7,
          (SELECT conversation_id FROM slack_bindings WHERE agent_id=$2)) RETURNING id,status`,
        [randomUUID(), id, 'prompt' in task ? task.prompt : continuePrompt, provider, model, browser_profile, continues],
      )
      return result.rows[0]
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new RuntimeError(409, 'This agent already has an active run')
      throw error
    }
  })
  return reply.code(201).send(run)
})
app.post<{ Params: { id: string; run: string } }>('/api/agents/:id/runs/:run/cancel', async (request, reply) => {
  const { id } = await getAgent(request.params.id)
  const run = z.uuid().parse(request.params.run)
  const { rowCount } = await db.query(`
    UPDATE runs SET cancel_requested = true,
      finished_at = CASE WHEN status = 'queued' THEN now() ELSE finished_at END,
      status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END
    WHERE agent_id = $1 AND id = $2 AND status IN ('queued','running')
  `, [id, run])
  if (!rowCount) throw new RuntimeError(409, 'The run is no longer active')
  return reply.code(204).send()
})

app.post<{ Params: { id: string; run: string } }>('/api/agents/:id/runs/:run/approval', async (request, reply) => {
  const { decision, kind } = z.object({ decision: z.enum(['allow', 'deny']), kind: approvalKind.default('slack') }).parse(request.body)
  const { table } = approvalTables[kind]
  const run = z.uuid().parse(request.params.run)
  return lockAgent(request.params.id, async (agent, client) => {
    requireEnabled(agent)
    const result = await client.query(`
      WITH active AS (SELECT id FROM runs WHERE id=$1 AND agent_id=$2 AND status='running' AND NOT cancel_requested FOR UPDATE)
      UPDATE ${table} SET status=$3 FROM active
      WHERE run_id=active.id AND status='pending' AND expires_at > clock_timestamp()
    `, [run, agent.id, decision === 'allow' ? 'allowed' : 'denied'])
    if (!result.rowCount) throw new RuntimeError(409, 'This approval is no longer available')
    return reply.code(204).send()
  })
})

app.post<{ Params: { id: string; run: string } }>('/api/agents/:id/runs/:run/review', async (request, reply) => {
  const run = z.uuid().parse(request.params.run)
  await lockAgent(request.params.id, async ({ id }, client) => {
    const { rowCount } = await client.query(`
      UPDATE runs SET reviewed_at=now() WHERE id=$1 AND agent_id=$2 AND reviewed_at IS NULL
        AND EXISTS (SELECT 1 FROM run_reviews v WHERE v.id=runs.id)
    `, [run, id])
    if (!rowCount) throw new RuntimeError(409, 'This run no longer needs review')
  })
  return reply.code(204).send()
})

app.server.on('upgrade', async (req, socket, head) => {
  socket.on('error', () => socket.destroy())
  try {
    const url = new URL(req.url ?? '/', 'http://internal')
    const match = /^\/ws\/agents\/([0-9a-f-]+)\/(watch|pointer|control|terminal)$/.exec(url.pathname)
    if (!match || req.headers.origin !== publicOrigin) throw new Error('Origin rejected')
    const hash = hashSession(req.headers.cookie)
    if (!hash) throw new Error('Authentication required')
    // Include pending upgrades so sign-out can close them before they start forwarding.
    const sockets = sessionSockets.get(hash) ?? new Set<Duplex>()
    sessionSockets.set(hash, sockets)
    sockets.add(socket)
    socket.once('close', () => {
      sockets.delete(socket)
      if (!sockets.size) sessionSockets.delete(hash)
    })
    const until = await sessionExpiry(hash)
    if (!until) throw new Error('Authentication required')
    const agent = await getAgent(match[1])
    if (socket.destroyed) return
    requireEnabled(agent)
    const { id } = agent
    const mode = match[2]
    const key = mode === 'watch' || mode === 'pointer' ? '' : z.uuid().parse(url.searchParams.get('lease'))
    const upstream = new WebSocket(runtimeWs('/agents/' + id + '/' + mode), {
      headers: { ...runtimeAuthorization, 'x-openborg-lease': key }, handshakeTimeout: 5000,
    })
    let forwarding = false
    const deny = () => {
      if (forwarding) socket.destroy()
      else if (!socket.destroyed && !socket.writableEnded) socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    }
    upstream.on('error', deny)
    upstream.on('unexpected-response', (_request, response) => {
      response.resume()
      deny()
      upstream.terminate()
    })
    socket.once('close', () => upstream.terminate())
    upstream.on('open', () => {
      if (socket.destroyed) return upstream.terminate()
      if (until <= Date.now()) {
        deny()
        return upstream.terminate()
      }
      forwarding = true
      wss.handleUpgrade(req, socket, head, client => {
        const timer = setTimeout(() => client.close(1008, 'Session expired'), Math.max(0, until - Date.now()))
        const forward = (source: WebSocket, destination: WebSocket) => {
          source.on('message', (data, binary) => {
            if (destination.readyState === WebSocket.OPEN && destination.bufferedAmount < 4 * 1024 * 1024) {
              destination.send(data, { binary })
            } else {
              source.terminate()
            }
          })
        }
        forward(client, upstream)
        forward(upstream, client)
        upstream.on('close', () => client.close())
        client.on('error', () => client.terminate())
        client.on('close', () => {
          clearTimeout(timer)
          upstream.terminate()
        })
      })
    })
  } catch {
    if (!socket.destroyed) socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
  }
})

await migrate()
await app.register(staticFiles, { root: fileURLToPath(new URL('../web/dist', import.meta.url)) })
await app.listen({ host: '0.0.0.0', port: 4080 })
if (computersOn()) void startWantedComputers()

// Starts an agent's computer without holding up the request that made the agent. A failure is written down, and the
// owner can start it from the workspace.
async function startComputer(id: string) {
  try {
    await lockAgent(id, (agent, client) => changeComputer(agent, 'start', client))
  } catch (error) {
    systemLog('warn', 'computer.start-failed', { agent: id, message: (error as Error).message })
  }
}

// When OpenBorg starts, the computers the owner left on start too, one at a time. The runtime manager may come up a
// little later, so each is tried again for a minute or two.
async function startWantedComputers() {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM agents WHERE computer_on AND halt_state = 'enabled' ORDER BY created_at")
  for (const { id } of rows) {
    for (let attempt = 1; ; attempt++) {
      try {
        await lockAgent(id, (agent, client) => changeComputer(agent, 'start', client))
        break
      } catch (error) {
        if (attempt >= 24 || (error instanceof RuntimeError && error.status < 500)) {
          systemLog('warn', 'computer.start-failed', { agent: id, message: (error as Error).message })
          break
        }
        await new Promise(resolve => setTimeout(resolve, 5000))
      }
    }
  }
}
systemLog('info', 'service.started', { version: openborgVersion })
void recoverLifecycleChanges()
