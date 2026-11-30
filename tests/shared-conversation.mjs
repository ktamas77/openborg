import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ownerClient, waitFor } from './owner-client.mjs'

const origin = process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080'
const owner = ownerClient(origin)
await owner.login()
const agent = await owner.request('/api/agents', { name: 'Shared conversation fixture', provider: 'anthropic' }, 201)
const base = '/api/agents/' + agent.id
const channel = 'C0123456789'
const user = 'U0123456789'
const credential = await owner.request('/api/vault', {
  name: 'Shared conversation fixture Slack', kind: 'slack_bot',
  slack: { token: 'xoxb-approved-message-fixture', channels: [channel] },
}, 201)
await owner.request('/api/vault/' + credential.id + '/grants', { agent: agent.id, allow: true })
const binding = { credential: credential.id, channel, users: [user] }
const key = await owner.request('/api/settings/mcp', { name: 'Shared conversation fixture MCP', agents: [agent.id], scopes: ['chat'] }, 201)
const client = new Client({ name: 'OpenBorg conversation test', version: '1.0' })
const tools = async (name, args = {}) => {
  const result = await client.callTool({ name, arguments: { agent_id: agent.id, ...args } })
  assert.ok(!result.isError, JSON.stringify(result.content))
  return JSON.parse(result.content[0].text)
}
const timeline = () => owner.request(base + '/runs')
const byId = async id => (await timeline()).find(run => run.id === id)
const submit = prompt => owner.request(base + '/runs', { prompt }, 201)
const complete = (id, shared = true) => waitFor(async () => {
  const run = await byId(id)
  if (['failed','interrupted'].includes(run?.status) || ['failed','uncertain'].includes(run?.slack_reply)) {
    throw new Error(JSON.stringify(run))
  }
  return run?.status === 'completed' && (!shared || run.slack_reply === 'sent') && run
}, 'completed and delivered conversation run')

try {
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), {
    requestInit: { headers: { authorization: 'Bearer ' + key.token } },
  }))
  await owner.request(base + '/computer', { action: 'start' })
  await waitFor(async () => (await owner.request(base + '/computer')).status === 'running', 'web computer')
  await owner.request(base + '/slack', binding)
  const prior = await submit('Conversation fixture private')
  assert.equal((await complete(prior.id, false)).slack_reply, null)

  await owner.request(base + '/slack', { ...binding, share_conversation: true })
  const web = await submit('Conversation fixture web')
  await waitFor(async () => (await byId(web.id))?.slack_reply === 'working', 'Slack starting message')
  assert.equal((await complete(web.id)).output, 'Conversation reply web')
  const slack = JSON.stringify({
    type: 'event_callback', team_id: 'T0123456789', event_id: 'Ev' + randomUUID().replaceAll('-', '').toUpperCase(),
    event: {
      type: 'app_mention', user, channel, text: '<@U9999999999> Conversation fixture slack',
      ts: '1795960000.000002', thread_ts: '1795960000.000001',
    },
  })
  const ts = String(Math.floor(Date.now() / 1000))
  const signature = 'v0=' + createHmac('sha256', 'openborg-slack-fixture-signing-key')
    .update('v0:' + ts + ':' + slack).digest('hex')
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(origin + '/api/slack/events', {
      method: 'POST', body: slack,
      headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': ts, 'x-slack-signature': signature },
    })
    assert.equal(response.status, 200)
  }
  const slackRun = await waitFor(async () => (await timeline()).find(run => run.prompt === 'Conversation fixture slack'), 'Slack turn')
  assert.equal((await complete(slackRun.id)).output, 'Conversation reply slack')
  const mcpInput = { prompt: 'Conversation fixture mcp', request_id: randomUUID() }
  const mcp = await tools('send_message', mcpInput)
  assert.equal((await tools('send_message', mcpInput)).id, mcp.id)
  assert.equal((await complete(mcp.id)).output, 'Conversation reply mcp')
  const remoteHistory = await tools('read_conversation')
  assert.deepEqual(remoteHistory.map(run => [run.id, run.source]), [
    [prior.id, 'web'], [web.id, 'web'], [slackRun.id, 'slack'], [mcp.id, 'mcp'],
  ])
  assert.equal(remoteHistory.at(-1).slack_delivery, 'sent')
  const earlier = await owner.request(base + '/runs?before=' + slackRun.id)
  assert.deepEqual(earlier.map(run => run.id), [prior.id, web.id])
  await owner.request(base + '/slack', { ...binding, share_conversation: false })
  const after = await submit('Conversation fixture after')
  assert.equal((await complete(after.id, false)).slack_reply, null)
  console.log('Verified scoped MCP, Slack and web history, a live Slack starting message, deduplication, and private history')
} finally {
  await client.close()
  await owner.request(base + '/slack', { disconnect: true })
  await owner.response('/api/settings/mcp/' + key.id + '/revoke', {}, 204)
  await owner.request(base + '/computer', { action: 'stop' })
}
