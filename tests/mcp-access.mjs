import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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
  const one = await open('One fixture agent', [alpha], ['chat', 'rename', 'work', 'computer', 'history', 'clipboard'])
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
  // The system log holds what a key changed and what it was refused, by key ID. Reading leaves no entry.
  const logged = async (event, agent) => (await owner.request('/api/system-log?query=' + event + (agent ? '&agent=' + agent : ''))).entries
  assert.partialDeepStrictEqual((await logged('mcp.request', alpha))[0], { service: 'api', level: 'info', event: 'mcp.request', key: one.id, permission: 'rename', agent: alpha })
  assert.partialDeepStrictEqual((await logged('mcp.failed', beta))[0],
    { level: 'warn', event: 'mcp.failed', key: one.id, permission: 'rename', agent: beta, message: 'MCP key does not permit this operation' })
  assert.deepEqual(await logged('mcp.', gamma), [])

  // Only a key for all agents that was given the permission turns the shared folder on and off for the installation.
  const tools = async client => (await client.listTools()).tools.map(tool => tool.name)
  assert.match((await owner.request('/api/settings/mcp', { name: 'Selected agents and the folder', agents: [alpha], scopes: ['shared'] }, 400)).error, /Only a key for all agents/)
  const keeper = await open('Shared folder keeper', null, ['shared'])
  assert.ok((await tools(keeper.client)).includes('set_shared_folder'))
  for (const key of [one, selected, all]) assert.ok(!(await tools(key.client)).includes('set_shared_folder'))
  // A call that the server refuses comes back as an error result or as a failed request, by the kind of refusal.
  const refusedCall = async (client, args) => (await call(client, 'set_shared_folder', args).catch(() => ({ isError: true }))).isError
  assert.ok(await refusedCall(all.client, { enabled: false }), 'A key without the permission does not have the tool')
  assert.deepEqual(await owner.request('/api/shared-folder'), { enabled: true })
  const sharedOf = async client => Object.fromEntries(value(await call(client, 'list_agents', {})).map(agent => [agent.id, agent.shared_folder]))
  // A new agent may change the folder. The owner makes alpha read-only.
  assert.deepEqual(await sharedOf(selected.client), { [alpha]: 'write', [beta]: 'write' })
  await owner.request('/api/agents/' + alpha + '/shared-folder', { access: 'read' })
  try {
    assert.deepEqual(await sharedOf(selected.client), { [alpha]: 'read', [beta]: 'write' })
    assert.ok(await refusedCall(keeper.client, { enabled: 'off' }))
    assert.deepEqual(value(await call(keeper.client, 'set_shared_folder', { enabled: false })), { enabled: false })
    assert.deepEqual(await owner.request('/api/shared-folder'), { enabled: false })
    assert.deepEqual(await sharedOf(selected.client), { [alpha]: 'off', [beta]: 'off' }, 'Every key sees what its agents have now')
    assert.partialDeepStrictEqual((await logged('mcp.request')).find(entry => entry.key === keeper.id), { level: 'info', permission: 'shared' })
    assert.equal((await logged('shared-folder.turned-off'))[0].event, 'shared-folder.turned-off')
    assert.deepEqual(value(await call(keeper.client, 'set_shared_folder', { enabled: true })), { enabled: true })
    assert.deepEqual(await sharedOf(selected.client), { [alpha]: 'read', [beta]: 'write' }, 'Each agent has its own setting again')
    // A revoked key turns nothing off.
    await owner.response(keys + '/' + keeper.id + '/revoke', {}, 204)
    assert.ok(await refusedCall(keeper.client, { enabled: false }))
    assert.deepEqual(await owner.request('/api/shared-folder'), { enabled: true })
  } finally {
    await owner.request('/api/shared-folder', { enabled: true })
    await owner.request('/api/agents/' + beta + '/shared-folder', { access: 'read' })
  }
  assert.ok(!JSON.stringify(await logged('mcp.', alpha)).includes(one.token))
  // Requests that fail are written a few times a minute for each key. A burst of them leaves the room in which
  // what the key changes afterwards is recorded.
  for (let n = 0; n < 15; n++) assert.ok((await call(one.client, 'rename_agent', { agent_id: beta, name: 'Forbidden' })).isError)
  const failed = (await logged('mcp.failed')).filter(entry => entry.key === one.id)
  assert.ok(failed.length <= 12, 'A burst of failed requests was written ' + failed.length + ' times')
  assert.ok(failed.some(entry => entry.message.startsWith('More requests with this key failed')))
  await call(one.client, 'rename_agent', { agent_id: alpha, name: 'Renamed through MCP' })
  assert.equal((await logged('mcp.request', alpha)).length, 2)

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
  assert.ok(!(await selected.client.listTools()).tools.some(tool => /clipboard/.test(tool.name)))
  assert.ok((await call(one.client, 'read_clipboard', { agent_id: beta })).isError)
  assert.match((await call(one.client, 'set_clipboard', { agent_id: alpha, text: 'Too early' })).content[0].text, /Start the computer/)
  value(await call(one.client, 'set_computer', { agent_id: alpha, action: 'start' }))
  await waitFor(async () => (await owner.request(alphaPath + '/computer')).status === 'running', 'MCP computer start')

  // Every key reads what the installation uses, with the running computers of its own agents and no others.
  const gammaPath = '/api/agents/' + gamma
  await owner.request(gammaPath + '/computer', { action: 'start' })
  await waitFor(async () => (await owner.request(gammaPath + '/computer')).status === 'running', 'a computer that only the key for all agents can see')
  assert.ok((await one.client.listTools()).tools.some(tool => tool.name === 'read_system_load'))
  const load = value(await call(one.client, 'read_system_load', {}))
  assert.deepEqual(load.agents.map(agent => agent.id), [alpha])
  assert.equal(load.agents[0].memoryLimit, 1536 * 2 ** 20)
  assert.ok(load.agents[0].memory > 0 && load.agents[0].memory < load.agents[0].memoryLimit && load.agents[0].name)
  assert.ok(load.host.cpus >= 1 && load.host.memory > load.agents[0].memoryLimit)
  assert.ok(load.services.some(service => service.name === 'api') && load.services.some(service => service.name === 'runtime'))
  assert.ok(!load.services.some(service => service.name === 'agent-image'), 'A computer is not a service')
  assert.deepEqual(value(await call(selected.client, 'read_system_load', {})).agents.map(agent => agent.id), [alpha], 'The other agent of this key has no running computer')
  const everyComputer = value(await call(all.client, 'read_system_load', {})).agents.map(agent => agent.id)
  assert.ok(everyComputer.includes(alpha) && everyComputer.includes(gamma))
  await waitFor(async () => Number.isInteger(value(await call(one.client, 'read_system_load', {})).agents[0]?.cpu), 'a processor figure in a second reading')
  await owner.request(gammaPath + '/computer', { action: 'stop' })
  await waitFor(async () => (await owner.request(gammaPath + '/computer')).status === 'stopped', 'the extra computer stopped')
  assert.ok(!value(await call(all.client, 'read_system_load', {})).agents.some(agent => agent.id === gamma), 'A stopped computer is not listed')
  assert.deepEqual(await logged('mcp.', gamma), [], 'Reading leaves no entry in the system log')

  // A key that may start and stop computers also chooses how much memory one gets, for its own agents only.
  assert.ok((await tools(one.client)).includes('set_computer_memory'))
  for (const key of [selected, all]) assert.ok(!(await tools(key.client)).includes('set_computer_memory'))
  const megabyte = 2 ** 20, dockerHas = Math.floor(load.host.memory / megabyte)
  assert.deepEqual(value(await call(one.client, 'set_computer_memory', { agent_id: alpha, megabytes: 2048 })), { megabytes: 2048, standard: 1536, host: dockerHas, waits: false })
  assert.equal(value(await call(one.client, 'read_system_load', {})).agents[0].memoryLimit, 2048 * megabyte, 'The running computer has more at once')
  const refusedMemory = async (client, args) => (await call(client, 'set_computer_memory', args).catch(() => ({ isError: true }))).isError
  assert.ok(await refusedMemory(one.client, { agent_id: beta, megabytes: 2048 }), 'An agent that is not the key’s')
  assert.ok(await refusedMemory(selected.client, { agent_id: alpha, megabytes: 4096 }), 'A key without the permission')
  for (const megabytes of [512, 2048.5, dockerHas + 1, '2048', undefined]) assert.ok(await refusedMemory(one.client, { agent_id: alpha, megabytes }), String(megabytes))
  assert.deepEqual([(await owner.request(alphaPath + '/memory')).megabytes, (await owner.request('/api/agents/' + beta + '/memory')).megabytes], [2048, null])
  assert.partialDeepStrictEqual((await logged('computer.memory-set', alpha))[0], { service: 'api', level: 'info', megabytes: 2048, own: true, waits: false })
  assert.partialDeepStrictEqual((await logged('mcp.request', alpha))[0], { key: one.id, permission: 'computer', agent: alpha })
  // What every computer gets is less than this one has now, so it waits until the computer next starts.
  assert.deepEqual(value(await call(one.client, 'set_computer_memory', { agent_id: alpha, megabytes: null })), { megabytes: null, standard: 1536, host: dockerHas, waits: true })
  assert.equal(value(await call(one.client, 'read_system_load', {})).agents[0].memoryLimit, 2048 * megabyte)
  const copied = 'árvíztűrő tükörfúrógép 🙂\nsecond line'
  assert.deepEqual(value(await call(one.client, 'read_clipboard', { agent_id: alpha })), { text: '' })
  assert.deepEqual(value(await call(one.client, 'set_clipboard', { agent_id: alpha, text: copied })), { id: alpha, characters: copied.length })
  assert.deepEqual(value(await call(one.client, 'read_clipboard', { agent_id: alpha })), { text: copied })
  assert.ok((await call(one.client, 'set_clipboard', { agent_id: alpha, text: 'x'.repeat(20001) })).isError)
  const longest = 'ő'.repeat(20000)
  value(await call(one.client, 'set_clipboard', { agent_id: alpha, text: longest }))
  assert.equal(value(await call(one.client, 'read_clipboard', { agent_id: alpha })).text, longest, 'The longest text should survive the round trip')
  value(await call(one.client, 'set_clipboard', { agent_id: alpha, text: copied }))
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
  await owner.response(alphaPath, { confirm_name: 'Renamed through MCP' }, 409, 'DELETE')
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

  // A task that stops at its limit can be continued through MCP, and the agent reads the stopped task and its checklist.
  const continuing = () => call(one.client, 'continue_task', { agent_id: alpha, request_id: randomUUID() })
  assert.match((await continuing()).content[0].text, /did not stop at a limit/)
  await owner.request(alphaPath + '/limits', { turns: 2, minutes: null })
  const ended = id => waitFor(async () => {
    const [item] = value(await call(one.client, 'read_conversation', { agent_id: alpha, run_id: id }))
    return item && !['queued', 'running'].includes(item.status) && item
  }, 'MCP task ' + id)
  const endless = value(await call(one.client, 'send_message', { agent_id: alpha, request_id: randomUUID(), prompt: 'Run the checklist fixture.' }))
  const stopped = await ended(endless.id)
  assert.deepEqual([stopped.status, stopped.limit_reached], ['failed', 'turns'])
  assert.deepEqual(stopped.checklist.map(item => item.status), ['done', 'in_progress', 'pending'])
  assert.equal(result.checklist, null)
  const resume = { agent_id: alpha, request_id: randomUUID() }
  const continued = value(await call(one.client, 'continue_task', resume))
  assert.equal(continued.url, origin + '/?agent=' + alpha + '&run=' + continued.id)
  assert.equal(value(await call(one.client, 'continue_task', resume)).id, continued.id, 'A retry should return the same continuation')
  const picked = await ended(continued.id)
  assert.deepEqual([picked.status, picked.limit_reached, picked.output], ['completed', null, 'Continued from the checklist.'])
  assert.ok((await continuing()).isError, 'A finished continuation leaves nothing to continue')
  assert.ok(!(await all.client.listTools()).tools.some(tool => tool.name === 'continue_task'), 'Continuing needs the chat permission')
  await owner.request(alphaPath + '/limits', { turns: null, minutes: null })
  // A task that ends with a question carries it in the conversation, and the answer is the next message.
  const ask = prompt => call(one.client, 'send_message', { agent_id: alpha, request_id: randomUUID(), prompt })
  const asked = await ended(value(await ask('Run the question fixture.')).id)
  assert.deepEqual([asked.status, asked.output, asked.question], ['completed', 'I checked both reports.',
    { question: 'Which report should I send?', options: ['The March report', 'The April report'] }])
  assert.equal((await ended(value(await ask('The April report')).id)).output, 'Sending the April report.')

  const deletion = await open('Delete fixture', [alpha, agent.id], ['delete'])
  const confirmed = { agent_id: alpha, confirm_name: 'Renamed through MCP' }
  assert.ok(!(await one.client.listTools()).tools.some(tool => tool.name === 'delete_agent'))
  assert.ok((await call(one.client, 'delete_agent', confirmed)).isError)
  assert.ok((await call(deletion.client, 'delete_agent', { agent_id: beta, confirm_name: agents[1].name })).isError)
  assert.ok((await call(deletion.client, 'delete_agent', { ...confirmed, confirm_name: agents[0].name })).isError)
  await owner.response(alphaPath, {}, 400, 'DELETE')
  await owner.response(alphaPath, { confirm_name: 'Stale name' }, 409, 'DELETE')
  const lease = await owner.request('/api/agents/' + alpha + '/takeover', {})
  await owner.response(alphaPath, { confirm_name: confirmed.confirm_name }, 409, 'DELETE')
  const blocked = await call(one.client, 'send_message', { ...turn, request_id: randomUUID() })
  assert.ok(blocked.isError)
  assert.match(blocked.content[0].text, /Release desktop takeover/)
  const held = await call(one.client, 'set_computer', { agent_id: alpha, action: 'restart' })
  assert.ok(held.isError)
  assert.match(held.content[0].text, /Release control/)
  for (const [tool, args] of [['read_clipboard', {}], ['set_clipboard', { text: 'During takeover' }]]) {
    assert.match((await call(one.client, tool, { agent_id: alpha, ...args })).content[0].text, /Release desktop takeover/)
  }
  assert.deepEqual(await owner.request(alphaPath + '/clipboard/read', { key: lease.key }), { text: copied },
    'The owner should see what the MCP client put on the clipboard')
  // With the display frozen the clear on release times out. The owner's text must still not reach the agent or the MCP client.
  const display = signal => execFileSync('docker', ['exec', '-u', 'borgdesk', 'openborg-agent-' + alpha, 'pkill', '-' + signal, 'Xvfb'])
  display('STOP')
  try {
    await owner.response('/api/agents/' + alpha + '/release', { key: lease.key }, 204)
    const refused = value(await call(one.client, 'send_message', { ...turn, request_id: randomUUID() }))
    const { error } = await waitFor(async () => (await owner.request(alphaPath + '/runs'))
      .find(entry => entry.id === refused.id && entry.status === 'failed'), 'the run refused before the clipboard is cleared')
    assert.match(error, /clipboard could not be cleared/)
  } finally { display('CONT') }
  assert.deepEqual(value(await call(one.client, 'read_clipboard', { agent_id: alpha })), { text: '' },
    'Releasing control should clear the desktop clipboard')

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
  const billing = await owner.request('/api/billing')
  assert.ok(billing.agents.some(item => item.id === alpha && item.calls > 0))
  const budget = await owner.request('/api/billing/limits')
  const resources = () => [
    ['container', 'openborg-agent-' + alpha], ['network', 'openborg-agent-net-' + alpha],
    ['volume', 'openborg-workspace-' + alpha], ['volume', 'openborg-home-' + alpha],
  ].map(([kind, name]) => execFileSync('docker', [kind, 'ls', ...(kind === 'container' ? ['-a'] : []),
    '--filter', 'name=' + name, '--format', kind === 'container' ? '{{.Names}}' : '{{.Name}}'], { encoding: 'utf8' }).trim())
  assert.ok(resources().every(Boolean))
  // Pin just this fixture's workspace so the first cleanup attempt can only finish partway.
  const holder = execFileSync('docker', ['create', '--network', 'none', '--mount',
    'type=volume,source=openborg-workspace-' + alpha + ',target=/workspace', 'openborg-agent:local', '/bin/true'], { encoding: 'utf8' }).trim()
  try {
    assert.equal(value(await call(deletion.client, 'delete_agent', confirmed)).status, 'deleting')
    assert.ok(!(await list(all.client)).has(alpha))
    await waitFor(() => {
      const [container, network, workspace, home] = resources()
      return !container && !network && workspace && !home
    }, 'partial cleanup with workspace held')
    await owner.response(alphaPath + '/resume', {}, 409)
    await owner.response(alphaPath + '/runs', { prompt: 'Blocked during deletion' }, 409)
  } finally { execFileSync('docker', ['rm', holder]) }
  await waitFor(async () => !(await owner.request('/api/teamwork')).agents.some(item => item.id === alpha), 'permanent agent deletion')
  assert.ok(resources().every(resource => !resource))
  assert.deepEqual((await owner.request('/api/billing')).total, billing.total)
  assert.deepEqual((await owner.request('/api/billing/limits')).limits, budget.limits)
  assert.deepEqual(await owner.request('/api/automations?agent=' + alpha), { automations: [], history: [] })
  assert.deepEqual(await list(selected.client), new Set([beta]))
  await owner.response(alphaPath + '/computer', undefined, 404)
  await owner.response(alphaPath, { confirm_name: confirmed.confirm_name }, 404, 'DELETE')

  await owner.response('/api/agents/' + agent.id, { confirm_name: agent.name }, 202, 'DELETE')
  await waitFor(async () => !(await owner.request('/api/teamwork')).agents.some(item => item.id === agent.id), 'never-started agent deletion')
  assert.ok((await call(creator.client, 'create_agent', creation)).isError)
  assert.deepEqual(await list(deletion.client), new Set())
  console.log('Verified agent deletion, scoped permissions, confirmation, Docker cleanup, billing retention, and template creation retries')
  console.log('Verified scoped MCP keys, shared web history, request deduplication, independent controls, historical pagination, workspace links, computer restart, the desktop clipboard, template grants, and revocation')
} finally {
  await Promise.all(clients.map(client => client.close()))
}
