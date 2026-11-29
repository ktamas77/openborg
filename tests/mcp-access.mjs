import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ownerClient, waitFor } from './owner-client.mjs'

const origin = process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080'
const owner = ownerClient(origin)
const keys = '/api/settings/mcp'
await owner.login()
const agents = await Promise.all(['Alpha', 'Beta', 'Gamma'].map(suffix =>
  owner.request('/api/agents', { name: 'MCP fixture ' + suffix + ' ' + Date.now() }, 201)))
const [alpha, beta, gamma] = agents.map(agent => agent.id)
const endpoint = new URL('/mcp', origin)
const clients = []
async function open(name, ids, scopes) {
  const issued = await owner.request(keys, { name, agents: ids, scopes }, 201)
  assert.equal(issued.endpoint, endpoint.href)
  const client = new Client({ name: 'OpenBorg integration test', version: '1.0' })
  clients.push(client)
  await client.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization: 'Bearer ' + issued.token } },
  }))
  return { client, ...issued }
}
const call = async (client, name, args) => client.callTool({ name, arguments: args })
const value = result => {
  assert.equal(result.isError, undefined, JSON.stringify(result.content))
  return JSON.parse(result.content[0].text)
}
const list = async client => new Set(value(await call(client, 'list_agents', {})).map(agent => agent.id))

try {
  const one = await open('One fixture agent', [alpha], ['chat', 'rename'])
  const selected = await open('Selected fixture agents', [alpha, beta], [])
  const all = await open('All fixture agents', null, ['cancel'])
  assert.deepEqual(await list(one.client), new Set([alpha]))
  assert.deepEqual(await list(selected.client), new Set([alpha, beta]))
  assert.ok((await list(all.client)).has(gamma))
  assert.ok(!(await selected.client.listTools()).tools.some(tool => tool.name === 'send_message'))
  assert.ok(!(await all.client.listTools()).tools.some(tool => tool.name === 'rename_agent'))
  assert.ok((await call(one.client, 'read_conversation', { agent_id: gamma })).isError)
  assert.ok((await call(one.client, 'rename_agent', { agent_id: beta, name: 'Forbidden' })).isError)
  assert.deepEqual(value(await call(one.client, 'rename_agent', { agent_id: alpha, name: 'Renamed through MCP' })),
    { id: alpha, name: 'Renamed through MCP' })
  assert.equal((await owner.request('/api/agents')).find(agent => agent.id === alpha).name, 'Renamed through MCP')

  const next = await owner.request('/api/agents', { name: 'MCP future fixture' }, 201)
  assert.ok((await list(all.client)).has(next.id))
  assert.ok(!(await list(selected.client)).has(next.id))

  const turn = { agent_id: alpha, request_id: randomUUID(), prompt: 'Report the browser profile ID.' }
  const run = value(await call(one.client, 'send_message', turn))
  assert.equal(value(await call(one.client, 'send_message', turn)).id, run.id)
  assert.ok((await call(one.client, 'send_message', { ...turn, prompt: 'an unrelated request' })).isError)

  const result = await waitFor(async () => {
    const [item] = value(await call(one.client, 'read_conversation', { agent_id: alpha, run_id: run.id }))
    if (item && ['failed', 'interrupted', 'cancelled'].includes(item.status)) throw new Error('MCP fixture ended as ' + item.status)
    return item?.status === 'completed' && item
  }, 'MCP task after starting the computer')
  assert.match(result.output, /Browser profile/)
  const web = await owner.request('/api/agents/' + alpha + '/runs')
  assert.equal(web.filter(item => item.id === run.id).length, 1)
  const webRun = web.find(item => item.id === run.id)
  assert.equal(webRun.mcp_source, 'One fixture agent')
  assert.ok(Date.parse(webRun.finished_at) >= Date.parse(webRun.created_at))

  const lease = await owner.request('/api/agents/' + alpha + '/takeover', {})
  const blocked = await call(one.client, 'send_message', { ...turn, request_id: randomUUID() })
  assert.ok(blocked.isError)
  assert.match(blocked.content[0].text, /Release desktop takeover/)
  await owner.response('/api/agents/' + alpha + '/release', { key: lease.key }, 204)

  const issuedKeys = JSON.stringify(await owner.request(keys))
  assert.ok(!issuedKeys.includes(one.token) && !issuedKeys.includes('digest'))
  const headers = {
    authorization: 'Bearer ' + one.token, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
  }
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { ...headers, origin: 'https://untrusted.example' }, body })).status, 403)
  await owner.response(keys + '/' + one.id + '/revoke', {}, 204)
  assert.equal((await fetch(endpoint, { method: 'POST', headers, body })).status, 401)
  await owner.request('/api/agents/' + alpha + '/computer', { action: 'stop' })
  console.log('Verified scoped MCP keys, shared web history, request deduplication, independent rename permission, and revocation')
} finally {
  await Promise.all(clients.map(client => client.close()))
}
