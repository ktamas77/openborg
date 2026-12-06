import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { db } from './db.ts'
import { slackWorkspaceSigningKey, withSlackTeam } from './slack-workspaces.ts'
import { runtime, RuntimeError } from './runtime.ts'
import { addSlackReaction, downloadSlackAttachment, setSlackSession, slackChannel, slackEmoji, slackFileId, SlackRateLimit, SlackRejected, slackTeam, slackTimestamp, uploadSlackAttachment } from './slack.ts'
import { maxWorkspaceBytes, workspaceName } from './workspace-files.ts'
import { auditSlack, grantedSlack, slackConnections } from './vault.ts'

const signingSecret = process.env.OPENBORG_SLACK_SIGNING_SECRET?.trim()
const legacySlackEventsEnabled = !!signingSecret && signingSecret.length >= 24
const slackUser = z.string().trim().regex(/^[UW][A-Z0-9]{8,24}$/)
const bindingInput = z.union([
  z.object({ disconnect: z.literal(true) }),
  z.object({ credential: z.uuid(), channel: slackChannel,
    share_conversation: z.boolean().default(false), users: z.array(slackUser).min(1).max(30).transform(users => [...new Set(users)]) }),
])
const envelope = z.object({
  type: z.literal('event_callback'), team_id: z.string().regex(/^T[A-Z0-9]{8,24}$/),
  event_id: z.string().regex(/^Ev[A-Z0-9]{8,50}$/), event: z.unknown(),
})
const mention = z.object({
  type: z.literal('app_mention'), channel: slackChannel, user: slackUser, ts: slackTimestamp, thread_ts: slackTimestamp.optional(),
  text: z.string().max(8000), bot_id: z.undefined().optional(), bot_profile: z.undefined().optional(),
  subtype: z.literal('file_share').optional(),
  files: z.array(z.object({ id: slackFileId })).max(20).optional(),
})

const stop = z.object({
  type: z.literal('agent_session_stopped'), channel: slackChannel, user: slackUser,
  thread_ts: slackTimestamp, event_ts: slackTimestamp,
})

const reaction = z.object({
  type: z.enum(['reaction_added','reaction_removed']), user: slackUser, reaction: slackEmoji,
  event_ts: slackTimestamp, item: z.object({ type: z.literal('message'), channel: slackChannel, ts: slackTimestamp }),
})

export function verifySlackRequest(secret: string, raw: Buffer, timestamp: unknown, signature: unknown, now = Date.now()) {
  if (typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > 300 ||
      typeof signature !== 'string' || !/^v0=[a-f0-9]{64}$/.test(signature)) return false
  const expected = createHmac('sha256', secret).update('v0:' + timestamp + ':').update(raw).digest()
  return timingSafeEqual(expected, Buffer.from(signature.slice(3), 'hex'))
}

export function slackRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/api/agents/:id/slack', async request => {
    const agent = z.uuid().parse(request.params.id)
    const { rows: [binding] } = await db.query('SELECT credential_id, channel, allowed_users, conversation_id IS NOT NULL AS share_conversation FROM slack_bindings WHERE agent_id=$1', [agent])
    const { rows: workspaces } = await db.query<{ credential_id: string; name: string }>('SELECT credential_id,name FROM slack_workspaces')
    const granted = await slackConnections(agent)
    const connections = workspaces.length ? workspaces.flatMap(workspace => {
      const connection = granted.find(item => item.id === workspace.credential_id)
      return connection ? [{ ...connection, name: workspace.name }] : []
    }) : legacySlackEventsEnabled ? granted : []
    return { configured: legacySlackEventsEnabled || workspaces.length > 0, connections, binding: binding ?? null }
  })
  app.post<{ Params: { id: string } }>('/api/agents/:id/slack', async request => {
    const agent = z.uuid().parse(request.params.id)
    const input = bindingInput.parse(request.body)
    if ('disconnect' in input) {
      await db.query('DELETE FROM slack_bindings WHERE agent_id=$1', [agent])
      return { connected: false }
    }
    const connection = await grantedSlack(input.credential, agent, input.channel, 'reply')
    if (!connection) throw new RuntimeError(403, 'Choose a Slack credential and channel granted to this agent')
    let team
    try { team = await slackTeam(connection, AbortSignal.timeout(12000)) }
    catch { throw new RuntimeError(422, 'Could not verify the Slack workspace for this token') }
    try {
      await withSlackTeam(team, async client => {
        const { rows: [registry] } = await client.query<{ managed: boolean; team: string | null }>(`
          SELECT EXISTS (SELECT 1 FROM slack_workspaces) AS managed,
            (SELECT team_id FROM slack_workspaces WHERE credential_id=$1) AS team
        `, [input.credential])
        if (!registry.team && (registry.managed || !legacySlackEventsEnabled)) {
          throw new RuntimeError(422, 'Connect a Slack workspace in Settings first')
        }
        if (registry.team && registry.team !== team) throw new RuntimeError(422, 'The bot token belongs to a different Slack workspace')
        await client.query(`
        INSERT INTO slack_bindings (agent_id,id,credential_id,team_id,channel,allowed_users,conversation_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (agent_id) DO UPDATE SET id=CASE
          WHEN (slack_bindings.credential_id,slack_bindings.team_id,slack_bindings.channel)
            IS DISTINCT FROM (EXCLUDED.credential_id,EXCLUDED.team_id,EXCLUDED.channel)
          THEN EXCLUDED.id ELSE slack_bindings.id END,credential_id=EXCLUDED.credential_id,
          team_id=EXCLUDED.team_id,channel=EXCLUDED.channel,allowed_users=EXCLUDED.allowed_users,
          conversation_id=CASE WHEN EXCLUDED.conversation_id IS NOT NULL
            AND (slack_bindings.credential_id,slack_bindings.team_id,slack_bindings.channel)
                = (EXCLUDED.credential_id,EXCLUDED.team_id,EXCLUDED.channel)
            THEN COALESCE(slack_bindings.conversation_id,EXCLUDED.conversation_id) ELSE EXCLUDED.conversation_id END
        WHERE (slack_bindings.credential_id,slack_bindings.team_id,slack_bindings.channel,slack_bindings.allowed_users,slack_bindings.conversation_id IS NOT NULL)
          IS DISTINCT FROM (EXCLUDED.credential_id,EXCLUDED.team_id,EXCLUDED.channel,EXCLUDED.allowed_users,EXCLUDED.conversation_id IS NOT NULL)
        `, [agent, randomUUID(), input.credential, team, input.channel, input.users, input.share_conversation ? randomUUID() : null])
      })
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new RuntimeError(409, 'This Slack channel already belongs to an agent')
      throw error
    }
    return { connected: true }
  })

  app.post<{ Params: { id: string; run: string } }>('/api/agents/:id/runs/:run/slack-file', async request => {
    const agent = z.uuid().parse(request.params.id)
    const run = z.uuid().parse(request.params.run)
    const input = z.object({ name: workspaceName, digest: z.string().regex(/^[a-f0-9]{64}$/).optional() }).parse(request.body)
    const { rows: [target] } = await db.query<{ credential_id: string; channel: string; thread_ts: string }>(`
      SELECT b.credential_id,b.channel,e.thread_ts FROM slack_events e
      JOIN slack_bindings b ON b.id=e.binding_id JOIN runs r ON r.id=e.run_id AND r.agent_id=b.agent_id
      WHERE r.id=$1 AND r.agent_id=$2
    `, [run, agent])
    if (!target) throw new RuntimeError(404, 'Slack thread unavailable')
    const connection = await grantedSlack(target.credential_id, agent, target.channel, 'attachment')
    if (!connection) throw new RuntimeError(403, 'Slack access is no longer available')
    const file = await runtime<{ data: string }>('/agents/' + agent + '/files/' + encodeURIComponent(input.name))
    const bytes = Buffer.from(file.data, 'base64')
    if (bytes.length > maxWorkspaceBytes) throw new RuntimeError(413, 'This file is larger than 4 MiB')
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (!input.digest) return { name: input.name, digest, size: bytes.length, channel: target.channel }
    if (input.digest !== digest) throw new RuntimeError(409, 'The file changed. Review it again before sharing.')
    const claim = await db.query(`
      INSERT INTO slack_file_shares (run_id,filename,digest,status)
      VALUES ($1,$2,$3,'sending') ON CONFLICT (run_id,filename,digest) DO UPDATE SET status='sending'
        WHERE slack_file_shares.status='failed'
    `, [run, input.name, digest])
    if (!claim.rowCount) throw new RuntimeError(409, 'This file already has a delivery record. Check this thread in Slack.')
    const status = await uploadSlackAttachment(connection, target.channel, target.thread_ts, input.name, bytes, AbortSignal.timeout(25000))
    await db.query('UPDATE slack_file_shares SET status=$4 WHERE run_id=$1 AND filename=$2 AND digest=$3', [run, input.name, digest, status])
    await auditSlack(status === 'sent' ? 'used' : status, target.credential_id, agent, target.channel, 'attachment')
    return { status }
  })

  void app.register(async events => {
    events.removeContentTypeParser('application/json')
    events.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => done(null, body))
    events.post<{ Params: { id?: string } }>('/api/slack/events/:id?', async (request, reply) => {
      const workspaceId = request.params.id
      const workspace = workspaceId ? await slackWorkspaceSigningKey(workspaceId) : undefined
      const secret = workspaceId ? workspace?.signing_secret : legacySlackEventsEnabled ? signingSecret : undefined
      if (!secret) return reply.code(404).send({ error: 'Slack events are disabled' })
      if (!Buffer.isBuffer(request.body) || !verifySlackRequest(secret, request.body,
        request.headers['x-slack-request-timestamp'], request.headers['x-slack-signature'])) {
        return reply.code(401).send({ error: 'Invalid Slack signature' })
      }
      let body: unknown
      try { body = JSON.parse(request.body.toString('utf8')) }
      catch { return reply.code(400).send({ error: 'Invalid Slack event' }) }
      const challenge = z.object({ type: z.literal('url_verification'), challenge: z.string().max(512) }).safeParse(body)
      if (challenge.success) return { challenge: challenge.data.challenge }
      const event = envelope.safeParse(body)
      if (!event.success) return { ok: true }
      const { team_id: team, event_id: id, event: payload } = event.data
      if (workspace && workspace.team_id !== team) return { ok: true }
      const installation = workspaceId ?? null
      const reacted = reaction.safeParse(payload)
      if (reacted.success) {
        const { type, user, reaction: emoji, event_ts: occurred, item } = reacted.data
        await db.query(`
          INSERT INTO slack_reactions (event_id,target_ts,user_id,emoji,occurred,active)
          SELECT e.event_id,$3,$4,$5,$6,$7 FROM slack_events e JOIN slack_bindings b ON b.id=e.binding_id
          JOIN vault_credentials c ON c.id=b.credential_id AND c.revoked_at IS NULL
          JOIN vault_grants g ON g.credential_id=c.id AND g.agent_id=b.agent_id
          WHERE b.team_id=$1 AND b.channel=$2 AND $4=ANY(b.allowed_users) AND $3 IN (e.message_ts,e.reply_ts)
            AND CASE WHEN $8::uuid IS NULL THEN NOT EXISTS (SELECT 1 FROM slack_workspaces w WHERE w.team_id=b.team_id)
              ELSE EXISTS (SELECT 1 FROM slack_workspaces w WHERE w.id=$8 AND w.team_id=b.team_id AND w.credential_id=b.credential_id) END
          ON CONFLICT (event_id,target_ts,user_id,emoji) DO UPDATE SET occurred=EXCLUDED.occurred,active=EXCLUDED.active
            WHERE slack_reactions.occurred < EXCLUDED.occurred
        `, [team, item.channel, item.ts, user, emoji, occurred, type === 'reaction_added', installation])
        return { ok: true }
      }
      const stopped = stop.safeParse(payload)
      if (stopped.success) {
        const { channel, user, thread_ts: thread, event_ts: occurred } = stopped.data
        await db.query(`
          UPDATE runs r SET cancel_requested=true
          FROM slack_events e JOIN slack_bindings b ON b.id=e.binding_id
          JOIN vault_credentials c ON c.id=b.credential_id AND c.revoked_at IS NULL
          JOIN vault_grants g ON g.credential_id=b.credential_id AND g.agent_id=b.agent_id
          WHERE r.id=e.run_id AND r.agent_id=b.agent_id AND r.status='running' AND NOT r.cancel_requested
            AND b.team_id=$1 AND b.channel=$2 AND e.thread_ts=$3 AND $4=ANY(b.allowed_users)
            AND r.created_at <= to_timestamp($5::double precision)
            AND CASE WHEN $6::uuid IS NULL THEN NOT EXISTS (SELECT 1 FROM slack_workspaces w WHERE w.team_id=b.team_id)
              ELSE EXISTS (SELECT 1 FROM slack_workspaces w WHERE w.id=$6 AND w.team_id=b.team_id AND w.credential_id=b.credential_id) END
        `, [team, channel, thread, user, occurred, installation])
        return { ok: true }
      }
      const message = mention.safeParse(payload)
      if (!message.success) return { ok: true }
      const { channel, user, text, ts, thread_ts: thread } = message.data
      const files = [...new Set(message.data.files?.map(file => file.id) ?? [])].slice(0, 3)
      const prompt = text.replace(/^<@[A-Z0-9]+>\s*/, '').trim() || (files.length ? 'Inspect the attached Slack files.' : '')
      if (!prompt) return { ok: true }
      await db.query(`
        INSERT INTO slack_events (event_id,binding_id,thread_ts,prompt,user_id,message_ts,file_ids,shared_conversation)
        SELECT $1,b.id,$2,$3,$6,$8,$9,b.conversation_id FROM slack_bindings b JOIN agents a ON a.id=b.agent_id
        JOIN vault_credentials c ON c.id=b.credential_id AND c.revoked_at IS NULL
        JOIN vault_grants g ON g.credential_id=b.credential_id AND g.agent_id=b.agent_id
        WHERE b.team_id=$4 AND b.channel=$5 AND $6=ANY(b.allowed_users) AND a.halt_state='enabled'
          AND CASE WHEN $7::uuid IS NULL THEN NOT EXISTS (SELECT 1 FROM slack_workspaces w WHERE w.team_id=b.team_id)
            ELSE EXISTS (SELECT 1 FROM slack_workspaces w WHERE w.id=$7 AND w.team_id=b.team_id AND w.credential_id=b.credential_id) END
          AND (SELECT count(*) FROM slack_events e WHERE e.binding_id=b.id AND e.run_id IS NULL AND e.user_id=ANY(b.allowed_users)) < 30
        FOR SHARE OF a
        ON CONFLICT (event_id) DO NOTHING
      `, [id, thread ?? ts, prompt, team, channel, user, installation, ts, files])
      return { ok: true }
    })
  })
}

export async function queueSlackRun() {
  await db.query(`
    WITH candidate AS (
      SELECT e.event_id,e.prompt,a.id AS agent_id,a.provider,a.model,a.browser_profile,e.shared_conversation
      FROM slack_events e JOIN slack_bindings b ON b.id=e.binding_id
      JOIN agents a ON a.id=b.agent_id
      JOIN vault_credentials c ON c.id=b.credential_id AND c.revoked_at IS NULL
      JOIN vault_grants g ON g.credential_id=b.credential_id AND g.agent_id=b.agent_id
      WHERE e.run_id IS NULL AND e.user_id=ANY(b.allowed_users) AND a.halt_state='enabled' AND NOT a.work_paused
        AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.agent_id=a.id AND r.status IN ('queued','running'))
      ORDER BY e.created_at,e.event_id FOR UPDATE OF a SKIP LOCKED LIMIT 1
    ), queued AS (
      INSERT INTO runs (id,agent_id,prompt,status,provider,model,browser_profile,shared_conversation)
      SELECT $1,agent_id,prompt,'queued',provider,model,browser_profile,shared_conversation FROM candidate
      ON CONFLICT DO NOTHING RETURNING id
    )
    UPDATE slack_events e SET run_id=q.id FROM candidate c, queued q WHERE e.event_id=c.event_id
  `, [randomUUID()])
}

export async function slackTaskAllowed(id: string, agent: string, run: string) {
  const result = await db.query(`
    SELECT 1 FROM slack_bindings b JOIN vault_credentials c ON c.id=b.credential_id AND c.revoked_at IS NULL
    JOIN vault_grants g ON g.credential_id=b.credential_id AND g.agent_id=b.agent_id
    JOIN slack_events e ON e.binding_id=b.id AND e.run_id=$3
    WHERE b.id=$1 AND b.agent_id=$2 AND e.user_id=ANY(b.allowed_users)
  `, [id, agent, run])
  return !!result.rowCount
}

export async function updateSlackRunSession(run: string, status: 'processing' | 'active', signal: AbortSignal) {
  try {
    const { rows: [thread] } = await db.query<{
      credential_id: string; channel: string; thread_ts: string; user_id: string; agent_id: string; name: string
    }>(`
      SELECT b.credential_id,b.channel,e.thread_ts,e.user_id,b.agent_id,a.name
      FROM slack_events e JOIN slack_bindings b ON b.id=e.binding_id JOIN agents a ON a.id=b.agent_id
      WHERE e.run_id=$1 AND ($2 <> 'processing' OR e.user_id=ANY(b.allowed_users))
    `, [run, status])
    if (!thread) return
    const connection = await grantedSlack(thread.credential_id, thread.agent_id, thread.channel, 'reply')
    if (!connection) return
    await setSlackSession(connection, thread.channel, thread.thread_ts, status,
      AbortSignal.any([signal, AbortSignal.timeout(4000)]),
      status === 'processing' ? { title: thread.name, user: thread.user_id } : undefined)
  } catch {
    // Conventional Slack bots can still receive tasks and replies without Agent View.
  }
}

export async function reactToSlackTask(run: string, input: unknown, signal: AbortSignal) {
  const parsed = z.object({ emoji: slackEmoji }).safeParse(input)
  if (!parsed.success) return { text: 'Use an emoji name such as thumbsup.' }
  const { rows: [target] } = await db.query<{ credential_id: string; channel: string; agent_id: string; message_ts: string }>(`
    UPDATE slack_events e SET reacted_with=$2
    FROM slack_bindings b, runs r
    WHERE e.binding_id=b.id AND e.run_id=r.id AND r.id=$1 AND r.agent_id=b.agent_id
      AND r.status='running' AND NOT r.cancel_requested AND e.reacted_with IS NULL AND e.message_ts IS NOT NULL
      AND e.user_id=ANY(b.allowed_users)
    RETURNING b.credential_id,b.channel,b.agent_id,e.message_ts
  `, [run, parsed.data.emoji])
  if (!target) return { text: 'A Slack task can react once to its triggering message.' }
  const release = () => db.query('UPDATE slack_events SET reacted_with=NULL WHERE run_id=$1 AND reacted_with=$2', [run, parsed.data.emoji])
  const connection = await grantedSlack(target.credential_id, target.agent_id, target.channel, 'reaction')
  if (!connection) {
    await release()
    return { text: 'Slack access is no longer available.' }
  }
  let result = 'used'
  try {
    await addSlackReaction(connection, target.channel, target.message_ts, parsed.data.emoji, AbortSignal.any([signal, AbortSignal.timeout(8000)]))
  } catch (failure) {
    result = failure instanceof SlackRejected || failure instanceof SlackRateLimit ? 'failed' : 'uncertain'
    if (result === 'failed') await release()
  }
  await auditSlack(result, target.credential_id, target.agent_id, target.channel, 'reaction')
  if (result === 'used') return { text: 'Slack confirmed the reaction.' }
  if (result === 'failed') return { text: 'Slack rejected the reaction. Check the scope or rate limit before trying again.' }
  return { text: 'Slack did not confirm the reaction. Check the message in Slack before trying again.' }
}

export async function slackThreadReactions(binding: string, thread: string) {
  const { rows } = await db.query<{ emoji: string }>(`
    SELECT r.emoji FROM slack_reactions r JOIN slack_events e USING (event_id)
      JOIN slack_bindings b ON b.id=e.binding_id
    WHERE e.binding_id=$1 AND e.thread_ts=$2 AND r.active AND r.user_id=ANY(b.allowed_users)
    ORDER BY r.occurred DESC LIMIT 12
  `, [binding, thread])
  return rows.map(({ emoji }) => ':' + emoji + ':').join(' ')
}

export async function importSlackAttachments(run: string, lease: string, signal: AbortSignal) {
  const { rows: [thread] } = await db.query<{ file_ids: string[]; credential_id: string; channel: string; agent_id: string }>(`
    SELECT e.file_ids,b.credential_id,b.channel,b.agent_id FROM slack_events e JOIN slack_bindings b ON b.id=e.binding_id
    WHERE e.run_id=$1 AND cardinality(e.file_ids)>0 AND e.user_id=ANY(b.allowed_users)
  `, [run])
  if (!thread) return ''
  const connection = await grantedSlack(thread.credential_id, thread.agent_id, thread.channel, 'attachment')
  if (!connection) return ''
  const stored: string[] = []
  for (const id of thread.file_ids) {
    signal.throwIfAborted()
    try {
      const file = await downloadSlackAttachment(connection, thread.channel, id, AbortSignal.any([signal, AbortSignal.timeout(12000)]))
      await runtime('/agents/' + thread.agent_id + '/import/' + lease, 'POST', { name: file.filename, data: file.data })
      stored.push('/workspace/' + file.filename)
      await auditSlack('used', thread.credential_id, thread.agent_id, thread.channel, 'attachment')
    } catch {
      await auditSlack('failed', thread.credential_id, thread.agent_id, thread.channel, 'attachment')
    }
  }
  return (stored.length ? '\nSlack attachments saved to the workspace: ' + stored.join(', ') : '') +
    (stored.length < thread.file_ids.length ? '\nSome attachments could not be imported.' : '')
}
