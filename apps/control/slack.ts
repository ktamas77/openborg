import { z } from 'zod'
import { maxWorkspaceBytes, workspaceName } from './workspace-files.ts'
import { externalSecret, resolveExternalSecret } from './secret-source.ts'

export const slackFileId = z.string().regex(/^F[A-Z0-9]{8,24}$/)
export const slackEmoji = z.string().regex(/^[a-z0-9_+-]{1,64}(?:::skin-tone-[2-6])?$/)
export const slackTimestamp = z.string().regex(/^\d{10,16}\.\d{6}$/)
export const slackChannel = z.string().trim().regex(/^[CGD][A-Z0-9]{8,24}$/)
const botToken = z.string().trim().regex(/^xoxb-[A-Za-z0-9-]{12,400}$/)
const endpoint = process.env.SLACK_BASE_URL ?? 'https://slack.com/api/'
export const slackConnection = z.object({
  channels: z.array(slackChannel).min(1).max(30).transform(values => [...new Set(values)]),
  notifications: z.boolean().default(false),
  messages: z.boolean().default(false),
}).and(z.union([
  z.object({ token: botToken, doppler: z.undefined().optional(), openbao: z.undefined().optional() }),
  externalSecret.and(z.object({ token: z.undefined().optional() })),
]))
export type SlackConnection = z.infer<typeof slackConnection>
export const slackRequest = z.object({ connection: z.uuid(), channel: slackChannel })

export class SlackRateLimit extends Error {
  seconds: number
  constructor(value: string | null) {
    super('Slack rate limit')
    const delay = Number(value ?? 60)
    this.seconds = Number.isFinite(delay) ? Math.max(1, Math.min(3600, Math.ceil(delay))) : 60
  }
}

export class SlackRejected extends Error {}

async function slackApi(connection: SlackConnection, channel: string, method: string, signal: AbortSignal, payload?: object, send = fetch, query = { channel, limit: '10' } as Record<string, string>) {
  if (!connection.channels.includes(channel)) throw new SlackRejected('Channel outside the connection grant')
  const token = botToken.parse(await resolveExternalSecret(connection, signal, send) ?? connection.token)
  const url = new URL(endpoint + method)
  if (!payload) url.search = new URLSearchParams(query).toString()
  const form = payload instanceof URLSearchParams
  const result = await send(url, {
    method: payload ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + token, accept: 'application/json', ...(payload ? { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' } : {}) },
    redirect: 'error', signal, body: form ? payload : payload ? JSON.stringify(payload) : undefined,
  })
  if (result.status === 429) throw new SlackRateLimit(result.headers.get('retry-after'))
  if (!result.ok && result.status < 500) throw new SlackRejected('Slack rejected the request')
  if (!result.ok) throw new Error('Slack service did not confirm the operation')
  const data = z.object({ ok: z.boolean() }).passthrough().parse(await result.json())
  if (!data.ok && method === 'files.completeUploadExternal' &&
      ['fatal_error','internal_error','request_timeout','service_unavailable'].includes(String(data.error))) {
    throw new Error('Slack did not confirm file sharing')
  }
  if (!data.ok) throw new SlackRejected('Slack rejected the operation')
  return data
}

export async function slackHistory(connection: SlackConnection, channel: string, signal: AbortSignal, send = fetch) {
  const response = await slackApi(connection, channel, 'conversations.history', signal, undefined, send)
  return JSON.stringify(z.array(z.object({ user: z.string().optional(), text: z.string(), ts: z.string() })).max(10)
    .parse(response.messages).map(item => ({ ...item, text: item.text.slice(0, 1000) })))
}

export async function testSlackConnection(connection: SlackConnection, signal: AbortSignal, send = fetch) {
  await slackApi(connection, connection.channels[0], 'auth.test', signal, {}, send)
}

export async function slackTeam(connection: SlackConnection, signal: AbortSignal) {
  const response = await slackApi(connection, connection.channels[0], 'auth.test', signal, {})
  return z.string().regex(/^T[A-Z0-9]{8,24}$/).parse(response.team_id)
}

export async function setSlackSession(connection: SlackConnection, channel: string, thread: string,
  status: 'processing' | 'active', signal: AbortSignal, initial?: { title: string; user: string }) {
  await slackApi(connection, channel, 'agents.sessions.setStatus', signal, {
    channel_id: channel, thread_ts: thread, status,
    ...(initial && { title: initial.title.slice(0, 200), initiator_user_id: initial.user }),
  })
}

export async function uploadSlackAttachment(connection: SlackConnection, channel: string, thread: string,
  name: string, bytes: Buffer, signal: AbortSignal, send = fetch): Promise<'sent' | 'failed' | 'uncertain'> {
  let authorized: SlackConnection
  let id: string
  let threadTs: string
  try {
    workspaceName.parse(name)
    threadTs = slackTimestamp.parse(thread)
    if (bytes.length > maxWorkspaceBytes) return 'failed'
    const token = botToken.parse(await resolveExternalSecret(connection, signal, send) ?? connection.token)
    authorized = { ...connection, token, doppler: undefined, openbao: undefined }
    const reserved = await slackApi(authorized, channel, 'files.getUploadURLExternal', signal, new URLSearchParams({ filename: name, length: String(bytes.length) }), send)
    id = slackFileId.parse(reserved.file_id)
    const url = new URL(z.url().parse(reserved.upload_url))
    if (url.origin !== 'https://files.slack.com' || url.username || url.password ||
        !url.pathname.startsWith('/upload/')) return 'failed'
    const transfer = await send(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array(bytes), redirect: 'error', signal })
    await transfer.body?.cancel()
    if (!transfer.ok) return 'failed'
    signal.throwIfAborted()
  } catch {
    return 'failed'
  }
  // Only the completion request can publish the reserved file to the thread.
  try {
    await slackApi(authorized, channel, 'files.completeUploadExternal', signal, {
      files: [{ id, title: name }], channel_id: channel, thread_ts: threadTs,
    }, send)
    return 'sent'
  } catch (failure) {
    return failure instanceof SlackRejected || failure instanceof SlackRateLimit ? 'failed' : 'uncertain'
  }
}

export async function downloadSlackAttachment(connection: SlackConnection, channel: string, fileId: string, signal: AbortSignal, send = fetch) {
  const id = slackFileId.parse(fileId)
  const result = await slackApi(connection, channel, 'files.info', signal, undefined, send, { file: id })
  const file = z.object({
    id: slackFileId, name: z.string().min(1).max(1024), size: z.number().int().nonnegative().max(maxWorkspaceBytes),
    url_private_download: z.url().optional(), url_private: z.url().optional(),
  }).parse(result.file)
  const url = new URL(file.url_private_download ?? file.url_private ?? '')
  if (file.id !== id || url.origin !== 'https://files.slack.com' || url.username || url.password ||
      !url.pathname.startsWith('/files-pri/')) throw new SlackRejected('Unrecognized Slack attachment')
  const token = botToken.parse(await resolveExternalSecret(connection, signal, send) ?? connection.token)
  const response = await send(url, { headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal })
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxWorkspaceBytes) {
    await response.body?.cancel()
    throw new SlackRejected('Slack attachment unavailable')
  }
  const chunks: Buffer[] = []
  let count = 0
  const reader = response.body.getReader()
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      count += chunk.value.length
      if (count > maxWorkspaceBytes) throw new SlackRejected('Slack attachment exceeds 4 MiB')
      chunks.push(Buffer.from(chunk.value))
    }
  } finally { await reader.cancel().catch(() => {}) }
  if (count !== file.size) throw new SlackRejected('Slack attachment size did not match its metadata')
  const prefix = 'slack-' + id + '-'
  const filename = workspaceName.parse(prefix + file.name.replace(/[^a-zA-Z0-9_. -]/g, '_').slice(0, 128 - prefix.length))
  return { filename, data: Buffer.concat(chunks).toString('base64') }
}

export async function addSlackReaction(connection: SlackConnection, channel: string, timestamp: string, name: string, signal: AbortSignal) {
  await slackApi(connection, channel, 'reactions.add', signal, { channel, timestamp, name })
}

export async function replyInSlackThread(connection: SlackConnection, channel: string, thread: string | null, text: string, signal: AbortSignal) {
  const response = await slackApi(connection, channel, 'chat.postMessage', signal, {
    channel, thread_ts: thread ?? undefined, text, mrkdwn: false, link_names: false, unfurl_links: false, unfurl_media: false,
  })
  return slackTimestamp.safeParse(response.ts).data
}

export async function slackNotify(connection: SlackConnection, channel: string, text: string, signal: AbortSignal, send = fetch) {
  if (!connection.notifications) throw new SlackRejected('Notifications are disabled for this credential')
  await postSlackMessage(connection, channel, text, signal, send)
}

export async function sendApprovedSlackMessage(connection: SlackConnection, channel: string, text: string, signal: AbortSignal) {
  if (!connection.messages) throw new SlackRejected('Agent messages are disabled for this credential')
  await postSlackMessage(connection, channel, text, signal)
}

async function postSlackMessage(connection: SlackConnection, channel: string, text: string, signal: AbortSignal, send = fetch) {
  await slackApi(connection, channel, 'chat.postMessage', signal, {
    channel, text, mrkdwn: false, link_names: false, unfurl_links: false, unfurl_media: false,
  }, send)
}
