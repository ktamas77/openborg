import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { ownerClient, waitFor } from './owner-client.mjs'

// Every computer gets the installation's amount of memory until the owner chooses an amount for one agent. More
// reaches that agent's computer as it runs, without starting it again. Less waits until it is stopped.
const origin = process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080'
const owner = ownerClient(origin)
await owner.login()
const stamp = Date.now()
const [heavy, light] = await Promise.all(['heavy', 'light'].map(role =>
  owner.request('/api/agents', { name: 'Memory ' + role + ' ' + stamp }, 201)))
const base = agent => '/api/agents/' + agent.id
const setting = agent => base(agent) + '/memory'
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const MiB = 2 ** 20
// What Docker holds the computer to. The same ID and start time say that it was neither replaced nor started again.
const computer = agent => {
  const [id, started, memory, swap, processors] = docker('inspect', '-f',
    '{{.Id}} {{.State.StartedAt}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.HostConfig.NanoCpus}}', 'openborg-agent-' + agent.id).trim().split(' ')
  return { id, started, memory: Number(memory) / MiB, swap: Number(swap) / MiB, processors: Number(processors) }
}
const running = agent => waitFor(async () => (await owner.request(base(agent) + '/computer')).status === 'running', agent.name)
const act = (agent, action) => owner.request(base(agent) + '/computer', { action })
const shown = async agent => (await owner.request(base(agent) + '/computer')).usage.memoryLimit / MiB
const logged = async agent => (await owner.request('/api/system-log?query=computer.memory-set&agent=' + agent.id)).entries

try {
  const { megabytes, standard, host } = await owner.request(setting(heavy))
  assert.equal(megabytes, null, 'A new agent has no amount of its own')
  assert.equal(host, Math.floor(Number(docker('info', '-f', '{{.MemTotal}}')) / MiB), 'What Docker has is read from Docker')
  assert.ok(Number.isInteger(standard) && standard >= 1024 && standard < host)
  // An amount between the usual one and what Docker has, so the check also runs on a small test host.
  const more = Math.min(standard * 2, host)
  assert.ok(more > standard, 'This host has room for a larger computer')

  await Promise.all([act(heavy, 'start'), act(light, 'start')])
  await Promise.all([running(heavy), running(light)])
  const first = computer(heavy), other = computer(light)
  assert.deepEqual([first.memory, first.swap, other.memory], [standard, standard * 2, standard])

  // More memory reaches the running computer at once. It is the same computer, and it did not start again.
  assert.deepEqual(await owner.request(setting(heavy), { megabytes: more }), { megabytes: more, standard, host, waits: false })
  assert.deepEqual(computer(heavy), { ...first, memory: more, swap: more * 2 })
  assert.equal(await shown(heavy), more, 'The workspace shows the new limit')
  assert.deepEqual(await owner.request(setting(heavy)), { megabytes: more, standard, host })
  assert.deepEqual(computer(light), other, 'Another agent’s computer keeps what it had')
  assert.equal((await owner.request(setting(light))).megabytes, null)
  assert.deepEqual((await logged(heavy)).map(({ service, level, megabytes, own, waits }) => ({ service, level, megabytes, own, waits })),
    [{ service: 'api', level: 'info', megabytes: more, own: true, waits: false }])
  assert.deepEqual(await logged(light), [])

  // Less waits until the computer is stopped: taken from a running one, it would end the pages open in it.
  assert.deepEqual(await owner.request(setting(heavy), { megabytes: 1024 }), { megabytes: 1024, standard, host, waits: true })
  assert.deepEqual(computer(heavy), { ...first, memory: more, swap: more * 2 })
  assert.equal((await owner.request(setting(heavy))).megabytes, 1024, 'The choice is saved while the computer waits for it')
  // A routine starts the stopped computer with the agent's amount. The computer is the same one, with its home and files.
  await act(heavy, 'stop')
  const routine = 'Memory routine ' + stamp
  await owner.request('/api/automations', {
    name: routine, agent: heavy.id, profile: 'default', prompt: 'Check the shared folder: write.', kind: 'once', when: new Date(Date.now() + 1500).toISOString(),
  }, 201)
  const ran = await waitFor(async () => (await owner.request('/api/automations')).history.find(item => item.name === routine && ['completed', 'failed'].includes(item.status)),
    'a routine on the smaller computer', 120000)
  assert.equal(ran.status, 'completed', ran.error)
  const smaller = computer(heavy)
  assert.deepEqual([smaller.id, smaller.memory, smaller.swap, smaller.processors], [first.id, 1024, 2048, first.processors])
  assert.notEqual(smaller.started, first.started)
  assert.equal(await shown(heavy), 1024)

  // Back to what every computer gets. That is more than it has, so it arrives at once.
  assert.deepEqual(await owner.request(setting(heavy), { megabytes: null }), { megabytes: null, standard, host, waits: false })
  assert.deepEqual(computer(heavy), { ...smaller, memory: standard, swap: standard * 2 })
  // Starting a computer that runs applies nothing that would take memory from it, and a restart applies the choice.
  assert.equal((await owner.request(setting(heavy), { megabytes: 1024 })).waits, true)
  await act(heavy, 'start')
  assert.equal(computer(heavy).memory, standard)
  await act(heavy, 'restart')
  await running(heavy)
  assert.deepEqual([computer(heavy).id, computer(heavy).memory], [first.id, 1024])

  // A stopped computer takes any amount, and has it when it next starts.
  await act(heavy, 'stop')
  assert.equal((await owner.request(setting(heavy), { megabytes: more })).waits, false)
  assert.equal(computer(heavy).memory, more)
  await act(heavy, 'start')
  await running(heavy)
  assert.deepEqual([computer(heavy).id, computer(heavy).memory, await shown(heavy)], [first.id, more, more])

  // An agent whose computer was never started has nothing to change yet, and gets its amount when one is made.
  const fresh = await owner.request('/api/agents', { name: 'Memory fresh ' + stamp }, 201)
  try {
    assert.deepEqual(await owner.request(setting(fresh), { megabytes: more }), { megabytes: more, standard, host, waits: false })
    await act(fresh, 'start')
    assert.equal(computer(fresh).memory, more)
  } finally {
    await owner.request(base(fresh) + '/halt', {}).catch(() => {})
  }

  // What is refused changes nothing. As much as Docker has would be no limit at all.
  const saved = await owner.request(setting(heavy))
  for (const refused of [{ megabytes: 1023 }, { megabytes: 262145 }, { megabytes: 2048.5 }, { megabytes: '2048' }, { megabytes: -2048 }, { megabytes: host + 1 }, {}, { megabytes: true }]) {
    await owner.request(setting(heavy), refused, 400)
  }
  assert.match((await owner.request(setting(heavy), { megabytes: host + 1 }, 400)).error, new RegExp('^Docker has ' + host + ' MB of memory\\.'))
  assert.deepEqual(await owner.request(setting(heavy)), saved)
  assert.equal(computer(heavy).memory, more)
  await owner.request('/api/agents/00000000-0000-4000-8000-000000000000/memory', { megabytes: 2048 }, 404)
  await owner.request('/api/agents/00000000-0000-4000-8000-000000000000/memory', undefined, 404)
  // Someone who is not signed in reads and changes nothing.
  const stranger = ownerClient(origin)
  await stranger.response(setting(heavy), undefined, 401)
  await stranger.response(setting(heavy), { megabytes: 2048 }, 401)
  assert.equal((await owner.request(setting(heavy))).megabytes, more)
  assert.deepEqual(computer(light), other, 'The other computer ran untouched through all of it')
  console.log('Computer memory checks passed')
} finally {
  await Promise.all([heavy, light].map(agent => owner.request(base(agent) + '/halt', {}).catch(() => {})))
}
