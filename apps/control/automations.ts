import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { db } from './db.ts'
import { RuntimeError } from './runtime.ts'
import { nextCron } from './schedules.ts'
import { enabledSlackNotifications } from './vault.ts'
import { slackChannel } from './slack.ts'

type Automation = {
  id: string; agent_id: string; name: string; prompt: string; kind: 'once' | 'cron' | 'webhook'
  browser_profile: string; cron: string | null; timezone: string; next_run_at: Date | null
  paused: boolean; revision: number; condition: 'always' | 'previous_completed'; webhook_hash: string | null
}
const profileId = z.union([z.literal('default'), z.uuid()])
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

const routineFields = {
  name: z.string().trim().min(1).max(80),
  prompt: z.string().trim().min(1).max(10000),
  cron: z.string().trim().max(100).optional(),
  when: z.iso.datetime().optional(),
  timezone: z.string().trim().max(80).default('UTC'),
}
const routineProposal = z.object({ ...routineFields, kind: z.enum(['once', 'cron']) })
const routineTiming = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('once'), when: z.iso.datetime() }),
  z.object({ kind: z.literal('cron'), cron: routineFields.cron.unwrap(), timezone: routineFields.timezone }),
])
const routineChanges = z.object({
  routine: z.uuid(), name: routineFields.name.optional(), prompt: routineFields.prompt.optional(),
  schedule: routineTiming.optional(), paused: z.boolean().optional(),
}).refine(value => value.name !== undefined || value.prompt !== undefined ||
  value.schedule !== undefined || value.paused !== undefined)
const routineUpdate = z.object({
  action: z.literal('update'), revision: z.number().int().positive(), changes: routineChanges,
})

const automationInput = z.object({
  ...routineFields, kind: z.enum(['cron', 'once', 'webhook']),
  agent: z.uuid(), profile: profileId.default('default'),
  condition: z.enum(['always', 'previous_completed']).default('always'),
  notification: z.object({ credential: z.uuid(), channel: slackChannel }).optional(),
})

function triggerTime(body: Pick<z.infer<typeof automationInput>, 'kind' | 'when' | 'cron'> & { timezone?: string }) {
  if (body.kind === 'once') {
    if (!body.when || Date.parse(body.when) <= Date.now()) throw new RuntimeError(400, 'Choose a future time')
    return new Date(body.when)
  }
  if (body.kind === 'cron') {
    try { return nextCron(body.cron ?? '', body.timezone ?? 'UTC', new Date()) }
    catch { throw new RuntimeError(400, 'Enter a valid five-field cron expression and IANA time zone') }
  }
  return null
}

async function createAutomation(client: Pick<PoolClient, 'query'>, body: z.infer<typeof automationInput>) {
  const when = triggerTime(body)
  const token = body.kind === 'webhook' ? randomBytes(32).toString('hex') : undefined
  const id = randomUUID()
  await client.query(`
    INSERT INTO automations (id, name, agent_id, browser_profile, prompt, kind, cron, timezone, next_run_at, condition, webhook_hash, notification_credential, notification_channel)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
  `, [id, body.name, body.agent, body.profile, body.prompt, body.kind, body.kind === 'cron' ? body.cron : null,
    body.timezone, when, body.condition, token ? hash(token) : null, body.notification?.credential ?? null, body.notification?.channel ?? null])
  return { id, webhookToken: token }
}

export async function proposeRoutine(run: string, input: unknown) {
  const parsed = routineProposal.safeParse(input)
  if (!parsed.success) return { text: 'Provide a routine name, task, and one-time or recurring schedule.' }
  const spec = parsed.data
  try { triggerTime(spec) }
  catch (failure) { return { text: (failure as Error).message } }
  return saveRoutineProposal(run, spec)
}

async function saveRoutineProposal(run: string, spec: object) {
  const { rowCount } = await db.query(`
    UPDATE runs r SET routine_proposal=$2::jsonb
    FROM agents a WHERE r.id=$1 AND r.agent_id=a.id AND r.status='running' AND NOT r.cancel_requested
      AND r.automation_id IS NULL AND a.halt_state='enabled' AND r.routine_proposal IS NULL
  `, [run, JSON.stringify({ ...spec, status: 'pending' })])
  return { text: rowCount ? 'Routine proposed. The owner can approve the task and schedule in OpenBorg.' : 'No new routine was proposed.' }
}

export async function listRoutines(agent: string, input: unknown) {
  const parsed = z.object({ name: routineFields.name.optional(), routine: z.uuid().optional() }).safeParse(input)
  if (!parsed.success) return { text: 'Use a routine name or ID to filter the list.' }
  const { name, routine } = parsed.data
  const { rows } = await db.query(`
    SELECT a.id,a.name,a.kind,a.cron,a.timezone,a.paused,a.next_run_at,
      COALESCE(p.name,'Default') AS profile, CASE WHEN $3::uuid IS NOT NULL THEN a.prompt END AS task
    FROM automations a LEFT JOIN browser_profiles p ON p.id::text=a.browser_profile AND p.agent_id=a.agent_id
    WHERE a.agent_id=$1 AND ($2::text IS NULL OR strpos(lower(a.name),lower($2))>0)
      AND ($3::uuid IS NULL OR a.id=$3)
    ORDER BY a.name,a.id LIMIT 31
  `, [agent, name ?? null, routine ?? null])
  return { text: JSON.stringify({ now: new Date().toISOString(), routines: rows.slice(0, 30), more: rows.length > 30 }) }
}

export async function proposeRoutineUpdate(run: string, agent: string, input: unknown) {
  const parsed = routineChanges.safeParse(input)
  if (!parsed.success) return { text: 'Choose a routine and supply at least one change.' }
  const changes = parsed.data
  const { rows: [item] } = await db.query<Automation & { profile_name: string }>(`
    SELECT a.*,COALESCE(p.name,'Default') AS profile_name
    FROM automations a LEFT JOIN browser_profiles p ON p.id::text=a.browser_profile AND p.agent_id=a.agent_id
    WHERE a.id=$1 AND a.agent_id=$2
  `, [changes.routine, agent])
  if (!item) return { text: 'Routine unavailable for this agent.' }
  if (item.kind === 'webhook' && changes.schedule) return { text: 'Webhook routines keep their webhook trigger.' }
  const schedule = changes.schedule
  try { if (schedule) triggerTime(schedule) }
  catch (failure) { return { text: (failure as Error).message } }
  return saveRoutineProposal(run, {
    action: 'update', changes, revision: item.revision, name: changes.name ?? item.name, original: item.name,
    prompt: changes.prompt, schedule, paused: changes.paused, profile: item.profile_name,
  })
}

async function applyRoutineUpdate(client: PoolClient, agent: string, proposal: z.infer<typeof routineUpdate>) {
  const { changes, revision } = proposal
  const { rows: [item] } = await client.query<Automation>(`
    SELECT * FROM automations WHERE id=$1 AND agent_id=$2 AND revision=$3 FOR UPDATE
  `, [changes.routine, agent, revision])
  if (!item) throw new RuntimeError(409, 'This routine changed. Ask the agent for a new proposal.')
  const schedule = changes.schedule
  if (schedule && item.kind === 'webhook') throw new RuntimeError(409, 'Webhook routines keep their webhook trigger.')
  const paused = changes.paused ?? item.paused
  const next = schedule ? triggerTime(schedule)
    : !paused && item.paused && item.kind === 'cron' ? nextCron(item.cron!, item.timezone, new Date()) : item.next_run_at
  await client.query(`
    UPDATE automations SET name=$2,prompt=$3,kind=$4,cron=$5,timezone=$6,next_run_at=$7,paused=$8,revision=revision+1
    WHERE id=$1
  `, [item.id, changes.name ?? item.name, changes.prompt ?? item.prompt, schedule?.kind ?? item.kind,
    schedule ? (schedule.kind === 'cron' ? schedule.cron : null) : item.cron,
    schedule ? (schedule.kind === 'cron' ? schedule.timezone : 'UTC') : item.timezone, next, paused])
  return item.id
}

async function inTransaction<T>(work: (client: PoolClient) => Promise<T>) {
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (failure) {
    await client.query('ROLLBACK')
    throw failure
  } finally {
    client.release()
  }
}

async function enqueue(client: PoolClient, item: Automation, key: string, source: string, scheduledFor: Date) {
  const prior = await client.query<{ run_id: string | null }>(
    'SELECT run_id FROM automation_occurrences WHERE automation_id = $1 AND trigger_key = $2', [item.id, key],
  )
  if (prior.rows[0]) return { duplicate: true, run: prior.rows[0].run_id }
  const { rows: [agent] } = await client.query<{ provider: string; model: string; halt_state: string; work_paused: boolean }>(
    'SELECT provider, model, halt_state, work_paused FROM agents WHERE id = $1 FOR UPDATE', [item.agent_id],
  )
  if (agent.halt_state !== 'enabled' || agent.work_paused) {
    if (source !== 'schedule') throw new RuntimeError(409, 'Resume the agent before running this automation')
    return { duplicate: false, run: null, deferred: true }
  }
  const review = await client.query('SELECT id FROM run_reviews WHERE automation_id=$1 LIMIT 1', [item.id])
  if (review.rowCount) {
    if (source !== 'schedule') throw new RuntimeError(409, 'Review the previous run before running this automation')
    return { duplicate: false, run: null, deferred: true }
  }
  const active = await client.query("SELECT id FROM runs WHERE agent_id = $1 AND status IN ('queued','running')", [item.agent_id])
  let reason: string | undefined
  if (active.rowCount) {
    if (source !== 'schedule') throw new RuntimeError(409, 'The agent already has an active run')
    reason = 'Agent busy'
  }
  if (!reason && source !== 'manual' && item.condition === 'previous_completed') {
    const previous = await client.query<{ status: string }>(
      "SELECT status FROM runs WHERE automation_id = $1 AND status NOT IN ('queued','running') ORDER BY created_at DESC LIMIT 1", [item.id],
    )
    if (previous.rows[0] && previous.rows[0].status !== 'completed') reason = 'Previous run did not complete'
  }
  const run = reason ? null : randomUUID()
  if (run) await client.query(`
    INSERT INTO runs (id, agent_id, prompt, status, provider, model, browser_profile, automation_id)
    VALUES ($1,$2,$3,'queued',$4,$5,$6,$7)
  `, [run, item.agent_id, item.prompt, agent.provider, agent.model, item.browser_profile, item.id])
  await client.query(`
    INSERT INTO automation_occurrences (automation_id, trigger_key, source, scheduled_for, run_id, reason)
    VALUES ($1,$2,$3,$4,$5,$6)
  `, [item.id, key, source, scheduledFor, run, reason ?? null])
  return { duplicate: false, run, skipped: reason ?? null }
}

export async function scheduleDue() {
  return inTransaction(async client => {
    const result = await client.query<Automation>(`
      SELECT a.* FROM automations a JOIN agents g ON g.id = a.agent_id
      WHERE NOT a.paused AND a.next_run_at <= now() AND g.halt_state = 'enabled' AND NOT g.work_paused
        AND NOT EXISTS (SELECT 1 FROM run_reviews v WHERE v.automation_id=a.id)
      ORDER BY a.next_run_at FOR UPDATE OF a SKIP LOCKED LIMIT 1
    `)
    const item = result.rows[0]
    if (!item?.next_run_at) return false
    const next = item.kind === 'cron' ? nextCron(item.cron!, item.timezone, new Date()) : null
    const outcome = await enqueue(client, item, item.next_run_at.toISOString(), 'schedule', item.next_run_at)
    if ('deferred' in outcome) return false
    await client.query('UPDATE automations SET next_run_at = $2 WHERE id = $1', [item.id, next])
    return true
  })
}

export function automations(app: FastifyInstance) {
  app.get('/api/automations', async request => {
    const { agent } = z.object({ agent: z.uuid().optional() }).parse(request.query)
    const [items, history] = await Promise.all([
      db.query(`
        SELECT a.id,a.name,a.agent_id,a.kind,a.cron,a.timezone,a.next_run_at,a.paused,g.name AS agent_name,
          COALESCE(p.name, 'Default') AS profile_name, a.condition, a.notification_channel,
          (SELECT v.id FROM run_reviews v WHERE v.automation_id=a.id ORDER BY v.created_at LIMIT 1) AS review_run
        FROM automations a JOIN agents g ON g.id=a.agent_id
        LEFT JOIN browser_profiles p ON p.id::text=a.browser_profile AND p.agent_id=a.agent_id
        WHERE ($1::uuid IS NULL OR a.agent_id=$1)
        ORDER BY a.created_at DESC
      `, [agent ?? null]),
      db.query(`
        SELECT e.automation_id,e.scheduled_for,e.source,e.reason,e.run_id,a.name,a.agent_id,
          r.status,r.error,r.ready_attempts,v.reason AS review_reason,n.state AS notification_state,n.error AS notification_error
        FROM automation_occurrences e JOIN automations a ON a.id=e.automation_id LEFT JOIN runs r ON r.id=e.run_id
        LEFT JOIN run_reviews v ON v.id=r.id
        LEFT JOIN notification_outbox n ON n.run_id=r.id
        WHERE ($1::uuid IS NULL OR a.agent_id=$1)
        ORDER BY e.created_at DESC LIMIT 40
      `, [agent ?? null]),
    ])
    return { automations: items.rows, history: history.rows }
  })

  app.get('/api/automations/notification-options', async request => {
    const { agent } = z.object({ agent: z.uuid() }).parse(request.query)
    return enabledSlackNotifications(agent)
  })

  app.post('/api/automations', async (request, reply) => {
    const body = automationInput.parse(request.body)
    const agent = await db.query('SELECT id FROM agents WHERE id = $1', [body.agent])
    if (!agent.rowCount) throw new RuntimeError(404, 'Agent not found')
    if (body.profile !== 'default') {
      const profile = await db.query('SELECT id FROM browser_profiles WHERE agent_id = $1 AND id = $2', [body.agent, body.profile])
      if (!profile.rowCount) throw new RuntimeError(404, 'Browser profile not found')
    }
    if (body.notification) {
      const destination = body.notification
      const options = await enabledSlackNotifications(body.agent)
      if (!options.some(option => option.id === destination.credential && option.channels.includes(destination.channel))) {
        throw new RuntimeError(400, 'Select a granted Slack notification channel')
      }
    }
    return reply.code(201).send(await createAutomation(db, body))
  })

  app.post<{ Params: { id: string; run: string } }>('/api/agents/:id/runs/:run/routine', async request => {
    const agent = z.uuid().parse(request.params.id)
    const run = z.uuid().parse(request.params.run)
    const { decision } = z.object({ decision: z.enum(['allowed', 'denied']) }).parse(request.body)
    return inTransaction(async client => {
      const { rows: [record] } = await client.query<{ routine_proposal: unknown; browser_profile: string }>(`
        SELECT routine_proposal, COALESCE(browser_profile,'default') AS browser_profile FROM runs
        WHERE id=$1 AND agent_id=$2 AND routine_proposal->>'status'='pending'
          AND status IN ('running','completed') AND NOT cancel_requested FOR UPDATE
      `, [run, agent])
      if (!record) throw new RuntimeError(409, 'This routine proposal is no longer available')
      let automation: string | undefined
      if (decision === 'allowed') {
        const { action } = z.object({ action: z.literal('update').optional() }).parse(record.routine_proposal)
        if (action === 'update') automation = await applyRoutineUpdate(client, agent, routineUpdate.parse(record.routine_proposal))
        else {
          const proposal = routineProposal.parse(record.routine_proposal)
          automation = (await createAutomation(client, {
            ...proposal, agent, profile: record.browser_profile, condition: 'always',
          })).id
        }
      }
      await client.query(`
        UPDATE runs SET routine_proposal=routine_proposal || $2::jsonb WHERE id=$1
      `, [run, JSON.stringify({ status: decision, automation })])
      return { status: decision, automation }
    })
  })

  app.post<{ Params: { id: string } }>('/api/automations/:id/pause', async request => {
    const id = z.uuid().parse(request.params.id)
    const { paused } = z.object({ paused: z.boolean() }).parse(request.body)
    return inTransaction(async client => {
      const { rows: [item] } = await client.query<Automation>('SELECT * FROM automations WHERE id = $1 FOR UPDATE', [id])
      if (!item) throw new RuntimeError(404, 'Automation not found')
      if (paused === item.paused) return { paused }
      const next = !paused && item.kind === 'cron'
        ? nextCron(item.cron!, item.timezone, new Date()) : item.next_run_at
      await client.query('UPDATE automations SET paused = $2, next_run_at = $3, revision=revision+1 WHERE id = $1', [id, paused, next])
      return { paused }
    })
  })

  app.post<{ Params: { id: string } }>('/api/automations/:id/run', async request => {
    const id = z.uuid().parse(request.params.id)
    return inTransaction(async client => {
      const { rows: [item] } = await client.query<Automation>('SELECT * FROM automations WHERE id = $1 FOR UPDATE', [id])
      if (!item) throw new RuntimeError(404, 'Automation not found')
      if (item.paused) throw new RuntimeError(409, 'Resume the automation before running it')
      return enqueue(client, item, randomUUID(), 'manual', new Date())
    })
  })

  app.post<{ Params: { id: string } }>('/api/hooks/:id', async request => {
    const id = z.uuid().parse(request.params.id)
    const bearer = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.authorization ?? '')?.[1]
    const key = z.string().regex(/^[a-zA-Z0-9_.:-]{1,100}$/).safeParse(request.headers['idempotency-key'])
    if (!bearer) throw new RuntimeError(401, 'Webhook authorization required')
    return inTransaction(async client => {
      const { rows: [item] } = await client.query<Automation>("SELECT * FROM automations WHERE id = $1 AND kind = 'webhook' FOR UPDATE", [id])
      if (!item?.webhook_hash || !timingSafeEqual(Buffer.from(item.webhook_hash), Buffer.from(hash(bearer)))) {
        throw new RuntimeError(401, 'Webhook authorization required')
      }
      if (!key.success) throw new RuntimeError(400, 'Send an Idempotency-Key header')
      if (item.paused) throw new RuntimeError(409, 'Automation is paused')
      return enqueue(client, item, key.data, 'webhook', new Date())
    })
  })
}
