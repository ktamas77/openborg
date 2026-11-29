import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { ownerClient, waitFor } from './owner-client.mjs'

const [mode, ...extra] = process.argv.slice(2)
assert.ok(['--disposable-installation', '--vault-only'].includes(mode) && !extra.length,
  'Use --disposable-installation for the model check or --vault-only for configured vault credentials')
const vaults = [
  ['doppler', process.env.OPENBORG_LIVE_DOPPLER_CREDENTIAL],
  ['openbao', process.env.OPENBORG_LIVE_OPENBAO_CREDENTIAL],
].filter(([, credentialId]) => credentialId)
if (mode === '--vault-only') assert.ok(vaults.length, 'Configure a Doppler or OpenBao test credential')
assert.ok(process.env.OPENBORG_PASSWORD, 'Set the test installation owner password')
const origin = new URL(process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080').origin
assert.ok(origin.startsWith('https://') || /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin))
const { login, request, response } = ownerClient(origin)
await login()

if (vaults.length) {
  const { credentials } = await request('/api/vault')
  for (const [source, credentialId] of vaults) {
    const record = credentials.find(item => item.id === credentialId)
    assert.equal(record?.metadata.source, source)
    assert.deepEqual(await request('/api/vault/' + credentialId + '/test', {}), { ready: true })
    console.log(source + ' resolved the configured live test secret')
  }
}

if (mode === '--disposable-installation') await checkProviders()

async function checkProviders() {
  const agents = []
  try {
    for (const provider of ['anthropic', 'openai']) {
      const marker = randomUUID()
      const agent = await request('/api/agents', { name: 'Live release ' + provider + ' ' + marker.slice(0, 8), provider }, 201)
      agents.push({ ...agent, provider, marker, base: '/api/agents/' + agent.id, file: 'release-' + marker + '.txt' })
    }
    await Promise.all(agents.map(async agent => {
      await request(agent.base + '/computer', { action: 'start' })
      await waitFor(async () => (await request(agent.base + '/computer')).status === 'running', agent.provider + ' desktop')
    }))
    const work = await Promise.all(agents.map(agent => request(agent.base + '/runs', {
      prompt: 'Use the web tool to visit https://example.com/. Save the page title and the exact marker ' + agent.marker +
        ' to /workspace/' + agent.file + ' using the shell. Keep the response brief.',
    }, 201)))
    const [claude, openai] = await Promise.all(agents.map(async (agent, index) => {
      const id = work[index].id
      const run = await waitFor(async () => (await request(agent.base + '/runs'))
        .find(item => item.id === id && !['queued', 'running'].includes(item.status)), agent.provider + ' live task', 300000)
      assert.equal(run.status, 'completed', agent.provider + ': ' + (run.error ?? run.status))
      assert.ok(run.activity.includes('web') && run.activity.includes('shell'), 'Expected visible browser and shell tool calls')
      const { files } = await request(agent.base + '/files')
      const other = agents[1 - index]
      assert.ok(files.includes(agent.file) && !files.includes(other.file), 'Workspaces should stay independent')
      const content = await (await response(agent.base + '/files/' + agent.file)).text()
      assert.ok(content.includes(agent.marker) && content.toLowerCase().includes('example domain'))
      const ledger = await request('/api/billing?days=7&provider=' + agent.provider)
      const usage = ledger.runs.filter(item => item.id === id)
      assert.ok(usage.some(item => item.calls > 0 && item.inputTokens + item.outputTokens > 0), 'Model usage should be recorded')
      assert.ok(ledger.agents.some(item => item.id === agent.id && item.calls > 0))
      const firstCall = Math.min(...usage.map(item => Date.parse(item.firstCallAt)))
      const finished = Date.parse(run.finished_at)
      assert.ok(firstCall < finished, 'Expected model calls and a recorded finish for ' + agent.provider)
      console.log(agent.provider + ' completed the live task and recorded usage')
      return { firstCall, finished }
    }))
    assert.ok(claude.firstCall < openai.finished && openai.firstCall < claude.finished,
      'Claude and OpenAI must have overlapping execution intervals')
    console.log('Claude and OpenAI execution overlapped on their separate computers')
  } finally {
    for (const outcome of await Promise.allSettled(agents.map(agent => request(agent.base + '/halt', {})))) {
      if (outcome.status === 'rejected') {
        process.exitCode = 1
        console.error('Could not stop a test agent. Check its state in the workspace.')
      }
    }
  }
}
