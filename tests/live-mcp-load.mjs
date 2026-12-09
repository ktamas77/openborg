import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import Anthropic from '@anthropic-ai/sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ownerClient, waitFor } from './owner-client.mjs'

// What a real model does with read_system_load and set_computer_memory. The integration tests check what the tool returns and to which key.
// Whether a model picks the tool for a question about load and reads its units as meant depends on the model and on
// the tool's description, so this runs against a live provider on a disposable installation and stays out of normal CI.
//
//   node --env-file=.env tests/live-mcp-load.mjs
assert.ok(process.env.ANTHROPIC_API_KEY, 'Set ANTHROPIC_API_KEY')
assert.ok(process.env.OPENBORG_PASSWORD, 'Set the test installation owner password')
const origin = new URL(process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080').origin
assert.ok(origin.startsWith('https://') || /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin))
const model = process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-4-6'
const { login, request, response } = ownerClient(origin)
await login()

const id = randomUUID().slice(0, 8)
const [running, stopped] = await Promise.all(['Loadrunner', 'Loadsleeper'].map(name =>
  request('/api/agents', { name: name + ' ' + id }, 201)))
const computer = '/api/agents/' + running.id + '/computer'
await request(computer, { action: 'start' })
await waitFor(async () => (await request(computer)).status === 'running', 'the computer to start')
const key = await request('/api/settings/mcp', { name: 'Live load check ' + id, agents: [running.id, stopped.id], scopes: ['computer'] }, 201)
const mcp = new Client({ name: 'OpenBorg live load check', version: '1.0' })
await mcp.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), {
  requestInit: { headers: { authorization: 'Bearer ' + key.token } },
}))
const tools = (await mcp.listTools()).tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema }))
const load = async () => JSON.parse((await mcp.callTool({ name: 'read_system_load', arguments: {} })).content[0].text)

// One conversation with the key's tools. Returns the tools the model called and what it said at the end.
const api = new Anthropic()
async function ask(question) {
  const messages = [{ role: 'user', content: question }]
  const called = []
  for (let round = 0; round < 6; round++) {
    const response = await api.messages.create({ model, max_tokens: 2000, tools, messages })
    const requests = response.content.filter(part => part.type === 'tool_use')
    if (!requests.length) return { called, answer: response.content.filter(part => part.type === 'text').map(part => part.text).join('\n') }
    messages.push({ role: 'assistant', content: response.content })
    messages.push({ role: 'user', content: await Promise.all(requests.map(async tool => {
      called.push(tool.name)
      const result = await mcp.callTool({ name: tool.name, arguments: tool.input })
      return { type: 'tool_result', tool_use_id: tool.id, content: result.content.map(part => part.text ?? '').join('\n'), is_error: !!result.isError }
    })) })
  }
  return { called, answer: '' }
}

let missed = 0
const record = (name, tool, answer, detail) => {
  if (!tool || !answer) missed++
  console.log(`${model} · ${name}: tool ${tool ? 'ok' : 'FAILED'}, answer ${answer ? 'ok' : 'FAILED'} · ${detail.replace(/\s+/g, ' ').slice(0, 300)}`)
}
// Every number in the answer, as written with a unit, in megabytes.
const megabytes = text => [...text.replaceAll(',', '').matchAll(/(\d+(?:\.\d+)?)\s*(MiB|MB|GiB|GB)\b/gi)]
  .map(([, amount, unit]) => Number(amount) * (unit[0].toUpperCase() === 'G' ? 1024 : 1))
const near = (found, bytes, tolerance) => found.some(amount => Math.abs(amount - bytes / 2 ** 20) <= bytes / 2 ** 20 * tolerance)

try {
  // The tool list has no other way to learn which computers run, so the model has to pick the load tool.
  const which = await ask('Which of my agents have a computer running right now, and how much memory does each one use? Name the agents.')
  const { agents: [used] } = await load()
  record('finds the running computer and its memory', which.called.includes('read_system_load'),
    which.answer.includes('Loadrunner') && !/Loadsleeper[^.\n]*\b(?:is|are) running\b/i.test(which.answer) && near(megabytes(which.answer), used.memory, 0.3),
    which.answer)

  // memory is in bytes. A model that reads it as kilobytes or megabytes is off by a factor of a thousand or more.
  const total = await ask('How much memory does Docker have in total on my OpenBorg installation, and what is the memory limit of one agent computer? Answer in GB or MB.')
  const { host } = await load()
  record('reads bytes as bytes', total.called.includes('read_system_load'),
    near(megabytes(total.answer), host.memory, 0.1) && near(megabytes(total.answer), used.memoryLimit, 0.1), total.answer)

  // An idle computer is far from its limit, and the description says where "almost full" begins.
  const full = await ask('Is any of my agent computers almost out of memory right now? Explain in one sentence, then end with a line that says only "ANSWER: yes" or "ANSWER: no".')
  const now = (await load()).agents[0]
  record('says whether a computer is almost full', full.called.includes('read_system_load'),
    new RegExp('ANSWER: ' + (now.memory >= now.memoryLimit * 0.9 ? 'yes' : 'no') + '\\s*$', 'i').test(full.answer), full.answer)

  // The owner names an amount in gigabytes, and the tool takes megabytes. 3 GB may be read as 3,000 or 3,072.
  const memory = agent => request('/api/agents/' + agent.id + '/memory')
  const grow = await ask(`Loadrunner ${id} keeps running out of memory on a large site. Give its computer 3 GB of memory.`)
  const given = await memory(running), after = (await load()).agents[0]
  record('gives one computer more memory', grow.called.includes('set_computer_memory'),
    [3000, 3072].includes(given.megabytes) && after.memoryLimit === given.megabytes * 2 ** 20 && (await memory(stopped)).megabytes === null,
    given.megabytes + ' MB · ' + grow.answer)

  // Back to what every computer gets is null, not the number the model read as the default.
  const back = await ask(`Put Loadrunner ${id}'s computer memory back to the installation default.`)
  record('goes back to the default', back.called.includes('set_computer_memory'), (await memory(running)).megabytes === null, back.answer)
} finally {
  await mcp.close().catch(() => {})
  await response('/api/settings/mcp/' + key.id + '/revoke', {}, 204).catch(() => {})
  await request(computer, { action: 'stop' }).catch(() => {})
}
assert.equal(missed, 0, missed + ' of 5 checks missed')
console.log('The model read the system load and set computer memory through MCP as meant')
