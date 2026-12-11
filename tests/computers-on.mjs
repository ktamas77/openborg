import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { ownerClient, waitFor } from './owner-client.mjs'

// With OPENBORG_COMPUTERS_ON, as in installations the desktop app makes, an agent's computer starts when the agent is
// made and starts again with OpenBorg, unless the owner stopped it.
const origin = process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080'
// The deployment's Compose files: COMPOSE_FILE when it names them, as it does for a second local stack. Without the
// test overlay, a recreated API would lose the fixtures the other tests use.
const files = process.env.COMPOSE_FILE ? [] : ['-f', 'docker-compose.yml', '-f', 'tests/compose.yml']
const compose = (env, ...args) => execFileSync('docker', ['compose', ...files, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } })
const healthy = () => waitFor(async () => (await fetch(origin + '/health').catch(() => undefined))?.ok, 'OpenBorg', 180_000)
const owner = ownerClient(origin)
const status = async agent => (await owner.request('/api/agents/' + agent.id + '/computer')).status
const running = agent => waitFor(async () => await status(agent) === 'running', agent.name + ' running', 180_000)

try {
  compose({ OPENBORG_COMPUTERS_ON: '1' }, 'up', '-d', '--no-build', 'api')
  await healthy()
  await owner.login()
  const stamp = Date.now()
  const [kept, stopped] = await Promise.all(['kept', 'stopped'].map(role => owner.request('/api/agents', { name: 'Computer on ' + role + ' ' + stamp }, 201)))
  // Nobody starts them: making the agents is enough.
  await Promise.all([running(kept), running(stopped)])
  await owner.request('/api/agents/' + stopped.id + '/computer', { action: 'stop' })
  await waitFor(async () => await status(stopped) === 'stopped', 'the stopped computer')

  // OpenBorg stops, which stops every computer, and starts again.
  compose({ OPENBORG_COMPUTERS_ON: '1' }, 'stop', 'api', 'runtime')
  compose({ OPENBORG_COMPUTERS_ON: '1' }, 'start', 'runtime', 'api')
  await healthy()
  await owner.login()
  await running(kept)
  assert.equal(await status(stopped), 'stopped', 'A computer the owner stopped stays off')
  console.log('computers-on: a new agent starts its computer, and the computers left on start again with OpenBorg')
} finally {
  // Other tests expect computers to start only when asked.
  compose({}, 'up', '-d', '--no-build', 'api')
  await healthy()
}
