import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { ownerClient, waitFor } from './owner-client.mjs'

// Agent computers belong to the installation that made them. They stop when OpenBorg stops, restart by themselves
// only when their desktop fails, and do not come back when Docker restarts. Their volumes say which agent they hold.
//
//   node --env-file=.env tests/computer-lifecycle.mjs
const origin = new URL(process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080').origin
const { login, request } = ownerClient(origin)
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120000 }).trim()
const inspect = (name, format) => docker('inspect', '--format', format, name)
await login()

const runtime = docker('compose', 'ps', '-q', 'runtime')
const project = inspect(runtime, '{{index .Config.Labels "com.docker.compose.project"}}')
const agent = await request('/api/agents', { name: 'Lifecycle ' + randomUUID().slice(0, 8) }, 201)
const base = '/api/agents/' + agent.id + '/computer'
const guest = 'openborg-agent-' + agent.id
const running = async () => (await request(base)).status === 'running'
// A computer of another installation on the same Docker, which this one must leave alone.
const neighbour = 'openborg-agent-' + randomUUID()
const started = () => inspect(guest, '{{.State.StartedAt}}')

try {
  await request(base, { action: 'start' })
  await waitFor(running, 'the computer to start', 90000)
  assert.equal(inspect(guest, '{{.HostConfig.RestartPolicy.Name}} {{index .Config.Labels "org.openborg.installation"}}'), 'on-failure ' + project)
  for (const kind of ['home', 'workspace']) {
    assert.equal(docker('volume', 'inspect', '--format', '{{index .Labels "org.openborg.agent"}}', `openborg-${kind}-${agent.id}`), agent.id)
  }

  // The desktop fails, as when the browser runs out of memory. The computer comes back by itself.
  const before = started()
  docker('exec', '-u', 'borgdesk', guest, 'pkill', '-o', 'chromium')
  await waitFor(() => started() !== before && inspect(guest, '{{.State.Running}}') === 'true', 'the computer to restart itself', 60000)
  await waitFor(running, 'the restarted computer to be ready', 90000)

  // A computer from before 1.24.0 came back with Docker. Its next start changes that, and keeps the computer.
  await request(base, { action: 'stop' })
  await waitFor(async () => (await request(base)).status === 'stopped', 'the computer to stop')
  const id = inspect(guest, '{{.Id}}')
  docker('update', '--restart', 'unless-stopped', guest)
  await request(base, { action: 'start' })
  await waitFor(running, 'the computer to start again', 90000)
  assert.equal(inspect(guest, '{{.Id}} {{.HostConfig.RestartPolicy.Name}}'), id + ' on-failure')

  docker('run', '-d', '--name', neighbour, '--label', 'org.openborg.agent=' + neighbour.slice(15), '--label', 'org.openborg.installation=elsewhere',
    '--network', 'none', '--entrypoint', 'sleep', inspect(guest, '{{.Config.Image}}'), '600')

  // Stopping OpenBorg stops its computers and nothing else. They stay stopped when OpenBorg starts again.
  docker('compose', 'stop', 'runtime')
  assert.equal(inspect(guest, '{{.State.Running}} {{.State.ExitCode}}'), 'false 0')
  assert.equal(inspect(neighbour, '{{.State.Running}}'), 'true')
  docker('compose', 'start', 'runtime')
  await waitFor(async () => (await request(base).catch(() => ({}))).status === 'stopped', 'the runtime manager to answer', 60000)
  assert.equal(inspect(guest, '{{.State.Running}}'), 'false')
  const [entry] = (await request('/api/system-log?query=computers.stopped-with-openborg')).entries
  assert.equal(entry?.event, 'computers.stopped-with-openborg')
  assert.ok(entry.computers >= 1)

  // The computer starts again when it is needed, with its home and workspace.
  await request(base, { action: 'start' })
  await waitFor(running, 'the computer to start after OpenBorg did', 90000)
} finally {
  try { docker('rm', '-f', neighbour) } catch { /* It was never made. */ }
  await request(base, { action: 'stop' }).catch(() => {})
}
console.log('Verified that computers stop with OpenBorg, restart only when their desktop fails, and label their volumes')
