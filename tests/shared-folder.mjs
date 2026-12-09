import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { ownerClient, waitFor } from './owner-client.mjs'

// The shared folder is one folder of the installation. Every agent reads it, the owner chooses which agents may change
// it and which have no access, and the owner can turn the folder off for all agents at once.
const origin = process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080'
const owner = ownerClient(origin)
await owner.login()
const stamp = Date.now()
const [writer, reader, outsider] = await Promise.all(['writer', 'reader', 'outsider'].map(role =>
  owner.request('/api/agents', { name: 'Shared folder ' + role + ' ' + stamp }, 201)))
const base = agent => '/api/agents/' + agent.id
const setting = agent => base(agent) + '/shared-folder'
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const guest = (agent, user, ...command) => docker('exec', '-u', user, 'openborg-agent-' + agent.id, ...command)
const start = async agent => {
  await owner.request(base(agent) + '/computer', { action: 'start' })
  await waitFor(async () => (await owner.request(base(agent) + '/computer')).status === 'running', agent.name)
}
const stop = agent => owner.request(base(agent) + '/computer', { action: 'stop' })
const files = async (agent, folder = '?folder=shared') => (await owner.request(base(agent) + '/files' + folder)).files
const upload = (agent, name, text, status = 201, folder = 'shared') =>
  owner.request(base(agent) + '/files', { name, data: Buffer.from(text).toString('base64'), folder }, status)
const download = async (agent, name) => (await owner.response(base(agent) + '/files/' + name + '?folder=shared')).text()
const everyone = '/api/shared-folder'
const container = agent => docker('inspect', '-f', '{{.Id}}', 'openborg-agent-' + agent.id).trim()
const restart = async agent => {
  await owner.request(base(agent) + '/computer', { action: 'restart' })
  await waitFor(async () => (await owner.request(base(agent) + '/computer')).status === 'running', agent.name + ' restarted')
}
// A task from the workspace, where the owner is. The fixture model completes "Check the shared folder: X." only when
// the agent was told X about the folder.
const task = async (agent, prompt) => {
  const run = await owner.request(base(agent) + '/runs', { prompt }, 201)
  return waitFor(async () => (await owner.request(base(agent) + '/runs')).find(item => item.id === run.id && ['completed', 'failed'].includes(item.status)), prompt)
}
const told = async (agent, access) => {
  const run = await task(agent, 'Check the shared folder: ' + access + '.')
  assert.equal(run.status, 'completed', agent.name + ' was not told that the shared folder is ' + access + ': ' + run.error)
}
// A routine, which runs with nobody there.
const routine = async (agent, prompt) => {
  const name = 'Shared folder routine ' + agent.id.slice(0, 8) + ' ' + Date.now()
  await owner.request('/api/automations', { name, agent: agent.id, profile: 'default', prompt, kind: 'once', when: new Date(Date.now() + 1500).toISOString() }, 201)
  return waitFor(async () => (await owner.request('/api/automations')).history.find(item => item.name === name && ['completed', 'failed'].includes(item.status)), name, 120000)
}
// What this run of the test wrote to the system log. The log outlives a run.
const began = new Date().toISOString()
const logged = async (event, agent) => (await owner.request('/api/system-log?query=' + event + (agent ? '&agent=' + agent.id : ''))).entries
  .filter(entry => entry.event === event && entry.time >= began)

try {
  // Nobody reads or sets the switch without the owner's session.
  assert.equal((await fetch(origin + everyone)).status, 401)
  assert.equal((await fetch(origin + everyone, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: '{"enabled":false}' })).status, 401)

  // The folder is on, and a new agent reads it. It changes nothing there until the owner says so.
  assert.deepEqual(await owner.request(everyone), { enabled: true })
  for (const agent of [writer, reader, outsider]) assert.deepEqual(await owner.request(setting(agent)), { access: 'read', enabled: true })
  await owner.request(setting(writer), { access: 'everything' }, 400)
  assert.deepEqual(await owner.request(setting(writer), { access: 'write' }), { access: 'write' })
  assert.deepEqual(await owner.request(setting(reader), { access: 'read' }), { access: 'read' })
  assert.deepEqual(await owner.request(setting(outsider), { access: 'off' }), { access: 'off' })
  assert.deepEqual(await owner.request(setting(outsider)), { access: 'off', enabled: true })
  await Promise.all([writer, reader, outsider].map(start))

  // A computer gets the folder when it is created, so the setting holds still while the computer runs.
  assert.match((await owner.request(setting(writer), { access: 'off' }, 409)).error, /Stop the computer/)
  assert.deepEqual(await owner.request(setting(writer), { access: 'write' }), { access: 'write' })

  // Each installation has its own folder, named as Compose names its volumes.
  const volume = (process.env.COMPOSE_PROJECT_NAME ?? 'openborg') + '_shared'
  const mounts = agent => docker('inspect', '-f', '{{range .Mounts}}{{.Name}}:{{.Destination}}:{{.RW}} {{end}}', 'openborg-agent-' + agent.id)
  assert.ok(mounts(writer).includes(volume + ':/shared:true'), mounts(writer))
  assert.ok(mounts(reader).includes(volume + ':/shared:false'), mounts(reader))
  assert.ok(!mounts(outsider).includes('/shared'), mounts(outsider))

  // The owner uploads once, through an agent that may change the folder, and every agent with access has the file.
  const name = 'shared-' + stamp + '.txt'
  const text = 'One copy for every agent ' + stamp
  assert.deepEqual(await upload(writer, name, text), { name })
  assert.ok((await files(writer)).includes(name))
  assert.ok((await files(reader)).includes(name))
  assert.equal(await download(reader, name), text)
  assert.ok(!(await files(writer, '')).includes(name), 'The shared folder is not the workspace')
  assert.equal(guest(reader, 'borgdesk', 'cat', '/shared/' + name), text)
  assert.equal(guest(reader, 'borgtool', 'cat', '/shared/' + name), text, 'The agent’s shell reads it too')

  // An agent that may only read cannot change the folder: not through Files, and not from inside its computer.
  assert.match((await upload(reader, 'from-reader-' + stamp + '.txt', 'no', 403)).error, /read the shared folder but not change it/)
  for (const user of ['borgdesk', 'borgtool']) {
    assert.throws(() => guest(reader, user, 'touch', '/shared/from-reader-' + stamp), /Read-only file system/)
    assert.throws(() => guest(reader, user, 'rm', '/shared/' + name), /Read-only file system/)
  }

  // An agent without the folder has nothing of it.
  assert.match((await owner.request(base(outsider) + '/files?folder=shared', undefined, 409)).error, /Give this agent the shared folder/)
  assert.match((await upload(outsider, 'from-outsider-' + stamp + '.txt', 'no', 409)).error, /Give this agent the shared folder/)
  await owner.response(base(outsider) + '/files/' + name + '?folder=shared', undefined, 409)
  assert.ok(!guest(outsider, 'borgdesk', 'ls', '-A', '/shared').includes(name))
  assert.throws(() => guest(outsider, 'borgdesk', 'touch', '/shared/from-outsider-' + stamp), /Read-only file system/)
  await owner.request(base(writer) + '/files?folder=elsewhere', undefined, 400)

  // What the agent's shell writes there reaches the other agents, and a task keeps the folder its agent was given.
  const fromShell = 'from-shell-' + stamp + '.txt'
  guest(writer, 'borgtool', 'sh', '-c', 'printf %s "written by a task" > /shared/' + fromShell)
  assert.equal(await download(reader, fromShell), 'written by a task')
  const run = await owner.request(base(writer) + '/runs', { prompt: 'Stream a reply in two parts.' }, 201)
  await waitFor(async () => (await owner.request(base(writer) + '/runs')).find(item => item.id === run.id)?.status === 'completed', 'a task with the shared folder')
  assert.ok(mounts(writer).includes(volume + ':/shared:true'))
  // Each agent is told what it has, so that it neither looks for a folder it lacks nor writes to one it cannot change.
  await Promise.all([[writer, 'write'], [reader, 'read'], [outsider, 'off']].map(([agent, access]) => told(agent, access)))

  // Taking the folder away, or making it read-only, holds from the next start, and the files stay for the others.
  await stop(writer)
  assert.deepEqual(await owner.request(setting(writer), { access: 'read' }), { access: 'read' })
  await start(writer)
  assert.throws(() => guest(writer, 'borgtool', 'touch', '/shared/after-' + stamp), /Read-only file system/)
  await upload(writer, 'after-' + stamp + '.txt', 'no', 403)
  assert.equal(await download(writer, name), text)
  await stop(writer)
  assert.deepEqual(await owner.request(setting(writer), { access: 'off' }), { access: 'off' })
  await start(writer)
  assert.ok(!mounts(writer).includes('/shared'), mounts(writer))
  await owner.request(base(writer) + '/files?folder=shared', undefined, 409)
  assert.equal(await download(reader, name), text)

  // The owner turns the folder off for all agents. Each agent keeps its own setting for when it is on again.
  await stop(writer)
  assert.deepEqual(await owner.request(setting(writer), { access: 'write' }), { access: 'write' })
  await start(writer)
  const before = { reader: container(reader), outsider: container(outsider) }
  await owner.request(everyone, { enabled: 'no' }, 400)
  await owner.request(everyone, {}, 400)
  assert.deepEqual(await owner.request(everyone, { enabled: false }), { enabled: false })
  assert.deepEqual(await owner.request(everyone, { enabled: false }), { enabled: false }, 'Turning it off twice is the same as once')
  assert.deepEqual(await owner.request(everyone), { enabled: false })
  assert.deepEqual(await owner.request(setting(writer)), { access: 'write', enabled: false })
  assert.deepEqual(await owner.request(setting(reader)), { access: 'read', enabled: false })
  assert.equal((await logged('shared-folder.turned-off')).length, 1, 'The log has the change once')

  // Files has nothing of the folder for anyone, and says why.
  for (const agent of [writer, reader, outsider]) {
    assert.match((await owner.request(base(agent) + '/files?folder=shared', undefined, 409)).error, /turned off for all agents/)
    assert.match((await upload(agent, 'while-off-' + stamp + '.txt', 'no', 409)).error, /turned off for all agents/)
    await owner.response(base(agent) + '/files/' + name + '?folder=shared', undefined, 409)
  }

  // Docker cannot take a folder out of a running computer, so no task starts on one that still has it. The owner is
  // there for a task from the workspace, and restarts the computer.
  assert.ok(mounts(writer).includes('/shared'), 'The running computer still has the folder')
  const refused = await task(writer, 'Check the shared folder: off.')
  assert.equal(refused.status, 'failed')
  assert.match(refused.error, /Restart the computer to apply its shared folder setting/)
  await restart(writer)
  assert.ok(!mounts(writer).includes('/shared'), mounts(writer))
  await told(writer, 'off')

  // Nobody is there for a routine. OpenBorg restarts the computer without the folder before the task, and says so.
  assert.ok(mounts(reader).includes('/shared'))
  assert.equal((await routine(reader, 'Check the shared folder: off.')).status, 'completed')
  assert.ok(!mounts(reader).includes('/shared'), mounts(reader))
  assert.notEqual(container(reader), before.reader)
  assert.partialDeepStrictEqual((await logged('computer.shared-folder-removed', reader))[0], { service: 'runtime', level: 'info', agent: reader.id })
  // A computer that never had the folder is left as it is.
  assert.equal((await routine(outsider, 'Check the shared folder: off.')).status, 'completed')
  assert.equal(container(outsider), before.outsider)
  assert.deepEqual(await logged('computer.shared-folder-removed', outsider), [])
  // A computer that starts while the folder is off does not get it, whatever its agent's own setting.
  await restart(reader)
  assert.ok(!mounts(reader).includes('/shared'), mounts(reader))

  // On again, each agent has what the owner chose for it. A running computer gets the folder at its next start. Until
  // then its tasks run, and the agent is told what its computer really has.
  assert.deepEqual(await owner.request(everyone, { enabled: true }), { enabled: true })
  assert.equal((await logged('shared-folder.turned-on')).length, 1)
  const running = { writer: container(writer), reader: container(reader) }
  await told(writer, 'off')
  assert.equal((await routine(reader, 'Check the shared folder: off.')).status, 'completed')
  assert.deepEqual({ writer: container(writer), reader: container(reader) }, running, 'Turning the folder on restarts no computer')
  assert.match((await owner.request(base(writer) + '/files?folder=shared', undefined, 409)).error, /Restart the computer to give it the shared folder/)
  await Promise.all([writer, reader].map(restart))
  assert.ok(mounts(writer).includes(volume + ':/shared:true'), mounts(writer))
  assert.ok(mounts(reader).includes(volume + ':/shared:false'), mounts(reader))
  await Promise.all([told(writer, 'write'), told(reader, 'read')])
  assert.equal(await download(writer, name), text, 'The files stayed while the folder was off')

  // The workspace and home of an agent are its own as before.
  assert.deepEqual(await upload(writer, 'own-' + stamp + '.txt', 'mine', 201, 'workspace'), { name: 'own-' + stamp + '.txt' })
  assert.ok(!(await files(reader, '')).includes('own-' + stamp + '.txt'))
  console.log('Shared folder checks passed')
} finally {
  await owner.request(everyone, { enabled: true }).catch(() => {})
  await Promise.all([writer, reader, outsider].map(agent => owner.request(base(agent) + '/halt', {}).catch(() => {})))
}
