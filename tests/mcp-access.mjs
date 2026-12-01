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
async function open(name, ids, scopes, templates) {
  const issued = await owner.request(keys, { name, agents: ids, scopes, templates }, 201)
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
  const one = await open('One fixture agent', [alpha], ['chat', 'rename', 'work', 'computer', 'history'])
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

  const template = await owner.request(keys + '/templates', { name: 'Approved fixture', agent: alpha }, 201)
  await owner.response(keys, { name: 'Forbidden creation grant', agents: [alpha], scopes: [], templates: [template.id] }, 400)
  const creator = await open('Template fixture', null, [], [template.id])
  assert.deepEqual(value(await call(creator.client, 'list_agent_templates', {})).map(item => item.id), [template.id])
  assert.ok(!(await one.client.listTools()).tools.some(tool => tool.name === 'create_agent'))
  const creation = { name: 'Created from MCP template', template_id: template.id, request_id: randomUUID() }
  assert.ok((await call(creator.client, 'create_agent', { ...creation, template_id: randomUUID() })).isError)
  const [created, retried] = await Promise.all([call(creator.client, 'create_agent', creation), call(creator.client, 'create_agent', creation)])
  const agent = value(created)
  assert.equal(value(retried).id, agent.id)
  assert.equal(agent.model, agents[0].model)
  assert.deepEqual([agent.url, value(retried).url], Array(2).fill(origin + '/?agent=' + agent.id))
  assert.equal((await owner.request('/api/agents/' + agent.id + '/computer')).status, 'stopped')
  await owner.response(keys + '/templates/' + template.id + '/revoke', {}, 204)
  assert.ok((await call(creator.client, 'create_agent', { ...creation, request_id: randomUUID() })).isError)

  assert.ok((await call(one.client, 'set_computer', { agent_id: beta, action: 'start' })).isError)
  assert.ok((await call(one.client, 'set_work_paused', { agent_id: beta, paused: true })).isError)
  assert.ok(!(await selected.client.listTools()).tools.some(tool => tool.name === 'set_work_paused'))
  const alphaPath = '/api/agents/' + alpha
  value(await call(one.client, 'set_computer', { agent_id: alpha, action: 'start' }))
  await waitFor(async () => (await owner.request(alphaPath + '/computer')).status === 'running', 'MCP computer start')
  value(await call(one.client, 'set_work_paused', { agent_id: alpha, paused: true }))
  const paused = await owner.request(alphaPath + '/computer')
  assert.equal(paused.workPaused, true)
  assert.equal(paused.status, 'running')
  assert.ok((await call(one.client, 'send_message', { agent_id: alpha, request_id: randomUUID(), prompt: 'Blocked while paused' })).isError)
  await owner.response(alphaPath + '/runs', { prompt: 'Blocked while paused' }, 409)
  const routine = await owner.request('/api/automations', {
    name: 'MCP history fixture', agent: alpha, prompt: 'Report the browser profile ID.', kind: 'webhook',
  }, 201)
  await owner.response('/api/automations/' + routine.id + '/run', {}, 409)
  value(await call(one.client, 'set_work_paused', { agent_id: alpha, paused: false }))


  const next = await owner.request('/api/agents', { name: 'MCP future fixture' }, 201)
  assert.ok((await list(all.client)).has(next.id))
  assert.ok(!(await list(selected.client)).has(next.id))

  const turn = { agent_id: alpha, request_id: randomUUID(), prompt: 'Report the browser profile ID.' }
  const run = value(await call(one.client, 'send_message', turn))
  const link = origin + '/?agent=' + alpha + '&run=' + run.id
  const again = value(await call(one.client, 'send_message', turn))
  assert.deepEqual([run.url, again.id, again.url], [link, run.id, link])
  assert.equal(value(await call(one.client, 'list_agents', {}))[0].url, origin + '/?agent=' + alpha)
  assert.ok((await call(one.client, 'send_message', { ...turn, prompt: 'an unrelated request' })).isError)

  const result = await waitFor(async () => {
    const [item] = value(await call(one.client, 'read_conversation', { agent_id: alpha, run_id: run.id }))
    if (item && ['failed', 'interrupted', 'cancelled'].includes(item.status)) throw new Error('MCP fixture ended as ' + item.status)
    return item?.status === 'completed' && item
  }, 'MCP task after starting the computer')
  assert.match(result.output, /Browser profile/)
  assert.equal(result.url, link)
  const web = await owner.request('/api/agents/' + alpha + '/runs')
  assert.equal(web.filter(item => item.id === run.id).length, 1)
  const webRun = web.find(item => item.id === run.id)
  assert.equal(webRun.mcp_source, 'One fixture agent')
  assert.ok(Date.parse(webRun.finished_at) >= Date.parse(webRun.created_at))

  await owner.request('/api/automations/' + routine.id + '/run', {})
  const routineRun = await waitFor(async () => {
    const [item] = value(await call(one.client, 'read_history', { agent_id: alpha, limit: 1 }))
    return item?.source === 'routine' && item.status === 'completed' && item
  }, 'MCP routine history')
  assert.equal(routineRun.url, origin + '/?agent=' + alpha + '&run=' + routineRun.id)
  assert.deepEqual(value(await call(one.client, 'read_conversation', { agent_id: alpha, limit: 1 })).map(item => item.id), [run.id])
  assert.deepEqual(value(await call(one.client, 'read_history', { agent_id: alpha, before: routineRun.id })).map(item => item.id), [run.id])
  assert.ok(!(await selected.client.listTools()).tools.some(tool => tool.name === 'read_history'))


  const lease = await owner.request('/api/agents/' + alpha + '/takeover', {})
  const blocked = await call(one.client, 'send_message', { ...turn, request_id: randomUUID() })
  assert.ok(blocked.isError)
  assert.match(blocked.content[0].text, /Release desktop takeover/)
  const held = await call(one.client, 'set_computer', { agent_id: alpha, action: 'restart' })
  assert.ok(held.isError)
  assert.match(held.content[0].text, /Release control/)
  await owner.response('/api/agents/' + alpha + '/release', { key: lease.key }, 204)

  assert.notEqual(value(await call(one.client, 'set_computer', { agent_id: alpha, action: 'restart' })).status, 'stopped')
  await waitFor(async () => (await owner.request(alphaPath + '/computer')).status === 'running', 'MCP computer restart')

  value(await call(one.client, 'set_computer', { agent_id: alpha, action: 'stop' }))
  await waitFor(async () => (await owner.request(alphaPath + '/computer')).status === 'stopped', 'MCP computer stop')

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
  console.log('Verified scoped MCP keys, shared web history, request deduplication, independent controls, historical pagination, workspace links, computer restart, template grants, and revocation')
} finally {
  await Promise.all(clients.map(client => client.close()))
}
