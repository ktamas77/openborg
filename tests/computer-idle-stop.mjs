import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { ownerClient, waitFor } from './owner-client.mjs'

// A computer nobody uses stops after the owner's time, and stays off when OpenBorg starts again. One that the owner
// controls, or that was used within the time, keeps running. The dispatcher asks once a minute with the owner's
// setting, from 5 minutes up, so this test asks the same way with seconds, for its own agents only.
//
//   node --env-file=.env tests/computer-idle-stop.mjs
const origin = new URL(process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080').origin
const { login, request, response } = ownerClient(origin)
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120000 }).trim()
const sql = query => docker('compose', 'exec', '-T', 'db', 'psql', '-U', 'openborg', '-d', 'openborg', '-tAc', query)
// What the dispatcher does each minute, for these agents and with this many seconds in place of the owner's minutes.
function stopIdle(seconds, agents) {
  const output = docker('compose', 'exec', '-T', 'dispatcher', 'node', '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
    const { stopIdleComputers } = await import('/app/apps/control/computer.ts')
    console.log('stopped:' + JSON.stringify(await stopIdleComputers(${seconds}, undefined, ${JSON.stringify(agents)})))
    process.exit(0)`)
  return JSON.parse(output.split('\n').find(line => line.startsWith('stopped:')).slice(8))
}
await login()

// On with 30 minutes until the owner changes it, from 5 minutes to a day, or 0 for never.
assert.deepEqual(await request('/api/computer-idle-stop'), { minutes: 30 })
for (const minutes of [3, 1441, '30', null]) await response('/api/computer-idle-stop', { minutes }, 400)

const stamp = randomUUID().slice(0, 8)
const [idle, controlled, filed] = await Promise.all(['Idle', 'Controlled', 'Filed'].map(name => request('/api/agents', { name: name + ' ' + stamp }, 201)))
const ids = [idle.id, controlled.id, filed.id]
const status = async agent => (await request('/api/agents/' + agent.id + '/computer')).status
let lease
try {
  await Promise.all(ids.map(id => request('/api/agents/' + id + '/computer', { action: 'start' })))
  await Promise.all([idle, controlled, filed].map(agent => waitFor(async () => await status(agent) === 'running', agent.name + ' running', 120000)))
  lease = await request('/api/agents/' + controlled.id + '/takeover', {})

  // Reading a computer's status is not using it. Its files are.
  await sleep(8000)
  await status(idle)
  await request('/api/agents/' + filed.id + '/files')
  assert.deepEqual(stopIdle(6, ids), [idle.id])
  assert.equal(await status(idle), 'stopped')
  assert.equal(await status(controlled), 'running', 'A computer the owner controls keeps running')
  assert.equal(await status(filed), 'running', 'A computer used within the time keeps running')
  assert.equal(sql(`SELECT computer_on FROM agents WHERE id='${idle.id}'`), 'f', 'An idle computer stays off when OpenBorg starts again')
  assert.equal(sql(`SELECT computer_on FROM agents WHERE id='${filed.id}'`), 't')
  const { entries } = await request('/api/system-log?query=computer.idle-stopped')
  assert.ok(entries.some(entry => entry.agent === idle.id && entry.minutes === 0), 'The system log says which computer stopped')

  // Control ends, and the time counts from then.
  await response('/api/agents/' + controlled.id + '/release', { key: lease.key }, 204)
  lease = undefined
  assert.ok(!stopIdle(6, ids).includes(controlled.id), 'Control has just ended')
  await sleep(8000)
  assert.ok(stopIdle(6, ids).includes(controlled.id))
  assert.equal(await status(controlled), 'stopped')

  // The owner's choice holds for all agents, and the workspace reads it back.
  assert.deepEqual(await request('/api/computer-idle-stop', { minutes: 0 }), { minutes: 0 })
  assert.deepEqual(await request('/api/computer-idle-stop'), { minutes: 0 })
  console.log('computer-idle-stop: computers nobody uses stop and stay off, and computers in use keep running')
} finally {
  if (lease) await response('/api/agents/' + controlled.id + '/release', { key: lease.key }, 204).catch(() => {})
  await request('/api/computer-idle-stop', { minutes: 30 })
  await Promise.all(ids.map(id => request('/api/agents/' + id + '/computer', { action: 'stop' }).catch(() => {})))
}
