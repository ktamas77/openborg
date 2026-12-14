import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, createHmac, generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import WebSocket from 'ws'
import { verifyConnectedWorkflow } from './connected-release.mjs'

const origin = process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080'
const password = process.env.OPENBORG_PASSWORD
assert.ok(password, 'Set OPENBORG_PASSWORD for the smoke test')
const compose = (...args) => execFileSync('docker', ['compose', '-f', 'docker-compose.yml', '-f', 'tests/compose.yml', ...args], {
  encoding: 'utf8', timeout: 90000,
})
let cookie = ''
async function call(path, data, { status, requestOrigin = origin } = {}) {
  const response = await fetch(origin + path, {
    method: data ? 'POST' : 'GET',
    headers: { cookie, origin: requestOrigin, ...(data ? { 'content-type': 'application/json' } : {}) },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(40000),
  })
  if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0]
  const body = response.status === 204 ? undefined : await response.json()
  assert.equal(response.status, status ?? (response.ok ? response.status : 200), JSON.stringify(body))
  return body
}
async function until(check, label, ms = 45000) {
  const stop = Date.now() + ms
  while (Date.now() < stop) {
    const result = await check()
    if (result) return result
    await wait(500)
  }
  throw new Error('Timed out waiting for ' + label)
}
function websocket(path, prefix, send) {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(origin.replace(/^http/, 'ws') + path, { headers: { origin, cookie } })
    const timeout = setTimeout(() => { client.terminate(); reject(Error('Socket timed out: ' + path)) }, 10000)
    let content = ''
    let matched = false
    client.on('error', reject)
    client.on('close', () => {
      clearTimeout(timeout)
      if (!matched) reject(Error('Socket closed before expected output: ' + path))
    })
    client.on('open', () => { if (send) client.send(Buffer.from(send)) })
    client.on('message', data => {
      content = (content + data.toString()).slice(-5000)
      if (content.includes(prefix)) {
        matched = true
        clearTimeout(timeout)
        client.close()
        resolve(content)
      }
    })
  })
}

await until(() => fetch(origin + '/health').then(response => response.ok).catch(() => false), 'API')
assert.equal((await fetch(origin + '/')).headers.get('x-robots-tag'), 'noindex, nofollow',
  'The private workspace should stay out of public search indexes')
await call('/api/agents', undefined, { status: 401 })
await call('/api/billing', undefined, { status: 401 })
await call('/api/vault', undefined, { status: 401 })
await call('/api/login', { password }, { status: 403, requestOrigin: 'https://untrusted.example' })
await call('/api/login', { password })
const agent = await call('/api/agents', { name: 'Smoke ' + Date.now() }, { status: 201 })
const base = '/api/agents/' + agent.id
await call(base + '/computer', { action: 'start' })
await until(async () => (await call(base + '/computer')).status === 'running', 'computer readiness', 75000)
console.log('Computer booted')
const sockets = '/ws/agents/' + agent.id
const watcher = new WebSocket(origin.replace(/^http/, 'ws') + sockets + '/watch', { headers: { origin, cookie } })
let owner
try {
  const [banner] = await once(watcher, 'message', { signal: AbortSignal.timeout(10000) })
  assert.match(banner.toString(), /^RFB 003\./)
  const [lease] = await Promise.all([
    call(base + '/takeover', {}),
    once(watcher, 'close', { signal: AbortSignal.timeout(10000) }),
  ])
  owner = lease
} finally {
  watcher.terminate()
}
await assert.rejects(websocket(sockets + '/watch', 'RFB 003.'), /403/)
await websocket(sockets + '/control?lease=' + owner.key, 'RFB 003.')
await websocket(sockets + '/terminal?lease=' + owner.key, 'terminal-ok', "printf 'terminal-%s\n' ok\r")
// The desktop clipboard is available only to the session that holds control.
const copied = 'árvíztűrő tükörfúrógép 🙂\nsecond line'
await call(base + '/clipboard', { key: randomUUID(), text: copied }, { status: 409 })
await call(base + '/clipboard/read', { key: randomUUID() }, { status: 409 })
await call(base + '/clipboard', { key: owner.key, text: 'x'.repeat(20001) }, { status: 400 })
await call(base + '/clipboard', { key: owner.key, text: copied }, { status: 204 })
assert.deepEqual(await call(base + '/clipboard/read', { key: owner.key }), { text: copied })
const longest = 'ő'.repeat(20000)
await call(base + '/clipboard', { key: owner.key, text: longest }, { status: 204 })
assert.equal((await call(base + '/clipboard/read', { key: owner.key })).text, longest, 'The longest text should survive the round trip')
await call(base + '/clipboard', { key: owner.key, text: copied }, { status: 403, requestOrigin: 'https://untrusted.example' })
// Text highlighted on the desktop goes to the primary selection, which releasing control clears with the clipboard.
const selection = (action, input) => execFileSync('docker', ['exec', '-i', '-u', 'borgdesk', '-e', 'DISPLAY=:1', '-e', 'XAUTHORITY=/tmp/openborg-xauth',
  'openborg-agent-' + agent.id, 'timeout', '5', 'xsel', '--primary', action], { encoding: 'utf8', input, timeout: 12000 })
selection('--input', 'highlighted during takeover')
assert.equal(selection('--output'), 'highlighted during takeover')
await call(base + '/release', { key: owner.key }, { status: 204 })
assert.equal(selection('--output'), '', 'Releasing control should clear highlighted text')
await call(base + '/clipboard/read', { key: owner.key }, { status: 409 })
await assert.rejects(websocket(sockets + '/control?lease=' + owner.key, 'RFB 003.'), /403/)
await websocket(sockets + '/watch', 'RFB 003.')
async function runTask(agentPath, task) {
  const run = await call(agentPath + '/runs', task, { status: 201 })
  return until(async () => {
    const current = (await call(agentPath + '/runs')).find(entry => entry.id === run.id)
    return current && !['running', 'queued'].includes(current.status) && current
  }, 'run completion', 120000)
}
async function runPrompt(agentPath, prompt) {
  const result = await runTask(agentPath, { prompt })
  assert.equal(result.status, 'completed', JSON.stringify(result))
  return result
}

const result = await runPrompt(base, 'Read openborg.test and save a report.')
assert.match(result.output, /OpenBorg Fixture saved/)
assert.deepEqual(result.activity, ['web', 'shell', 'screenshot'])
assert.equal((await runPrompt(base, 'Run the split provider key fixture.')).output, 'Before [redacted] after.')
const longerTask = await runPrompt(base, 'Run the longer task fixture.')
assert.equal(longerTask.activity.length, 13)
assert.equal(longerTask.output, 'Completed after thirteen tool turns.')

// Task limits: the server defaults apply until an agent sets its own, and zero turns a limit off.
const serverLimits = { turns: 40, minutes: 5 }
assert.deepEqual(await call(base + '/limits'), { turns: null, minutes: null, defaults: serverLimits })
for (const invalid of [{ turns: 1001, minutes: null }, { turns: null, minutes: 1441 }, { turns: -1, minutes: null }, { turns: 1.5, minutes: null }, { turns: 3 }]) {
  await call(base + '/limits', invalid, { status: 400 })
}
assert.deepEqual(await call(base + '/limits', { turns: 3, minutes: null }), { turns: 3, minutes: null, defaults: serverLimits })
const endless = { prompt: 'Run the endless task fixture.' }
const stopped = await runTask(base, endless)
assert.deepEqual([stopped.status, stopped.limit_reached, stopped.activity.length], ['failed', 'turns', 3], JSON.stringify(stopped))
assert.equal(stopped.error, 'This task reached its 3-turn limit. Continue it or send a follow-up, and the agent picks it up where it stopped.')
// Only the latest task continues, and only when a limit stopped it. The fixture answers when it can read the stopped task.
await call(base + '/runs', { continues: randomUUID() }, { status: 409 })
const continued = await runTask(base, { continues: stopped.id })
assert.deepEqual([continued.status, continued.output, continued.limit_reached], ['completed', 'Continued after the limit.', null], JSON.stringify(continued))
await call(base + '/runs', { continues: stopped.id }, { status: 409 })
// With no turn limit the task goes past the default of 40 turns, until its one-minute limit stops it.
await call(base + '/limits', { turns: 0, minutes: 1 })
const timed = await runTask(base, endless)
assert.deepEqual([timed.status, timed.limit_reached], ['failed', 'minutes'], JSON.stringify({ ...timed, activity: timed.activity.length }))
assert.match(timed.error, /^This task reached its 1-minute limit\. /)
assert.ok(timed.activity.length > 40, 'A task without a turn limit stopped after ' + timed.activity.length + ' turns')
// A typed follow-up reads the stopped task too.
assert.equal((await runPrompt(base, 'Continue the previous task from where it stopped.')).output, 'Continued after the limit.')
// The agent's checklist is saved with the task, and a continuation reads how far it got.
await call(base + '/limits', { turns: 2, minutes: null })
const listed = await runTask(base, { prompt: 'Run the checklist fixture.' })
assert.deepEqual([listed.status, listed.limit_reached, listed.activity], ['failed', 'turns', ['checklist', 'checklist']], JSON.stringify(listed))
assert.deepEqual(listed.checklist, [
  { text: 'Open the report', status: 'done' }, { text: 'Fill in the totals', status: 'in_progress' }, { text: 'Send the summary', status: 'pending' },
])
assert.equal((await runTask(base, { continues: listed.id })).output, 'Continued from the checklist.')
assert.equal(stopped.checklist, null, 'A task without a checklist has none')
assert.deepEqual(await call(base + '/limits', { turns: null, minutes: null }), { turns: null, minutes: null, defaults: serverLimits })
// A task can end with a question and the answers the agent offers. The answer is the next request, and the fixture
// replies to it only when that task is shown the question.
const asked = await runPrompt(base, 'Run the question fixture.')
assert.deepEqual([asked.output, asked.activity, asked.question], ['I checked both reports.', ['ask_question', 'ask_question'],
  { question: 'Which report should I send?', options: ['The March report', 'The April report'] }], JSON.stringify(asked))
const answered = await runPrompt(base, 'The April report')
assert.deepEqual([answered.output, answered.question], ['Sending the April report.', null])
// A run lease lasts for as long as the dispatcher keeps renewing it.
compose('exec', '-T', '-e', 'OPENBORG_TEST_AGENT=' + agent.id, 'dispatcher', 'node', '--input-type=module', '-e', `
  import assert from 'node:assert/strict'
  import { setTimeout as wait } from 'node:timers/promises'
  const base = 'http://runtime:3091/agents/' + process.env.OPENBORG_TEST_AGENT
  const request = (path, method, data) => fetch(base + path, { method,
    headers: { authorization: 'Bearer ' + process.env.RUNTIME_TOKEN, ...(data ? { 'content-type': 'application/json' } : {}) },
    body: data && JSON.stringify(data) })
  const { key } = await (await request('/lease', 'POST', { mode: 'run' })).json()
  const renew = async (lease = key) => {
    const response = await request('/lease/' + lease + '/renew', 'POST')
    return [response.status, (await response.json()).until]
  }
  const [, first] = await renew()
  await wait(50)
  const [status, second] = await renew()
  assert.ok(status === 200 && second > first && second > Date.now() + 300000, 'Renewing should move the expiry: ' + first + ' ' + second)
  assert.equal((await renew('another-key'))[0], 409)
  assert.equal((await request('/lease/' + key, 'DELETE')).status, 204)
  assert.equal((await renew())[0], 409, 'A released lease cannot be renewed')
`)

if (process.env.OPENBORG_TEST_RECOVERY === '1') {
  compose('exec', '-T', '-e', 'OPENBORG_TEST_AGENT=' + agent.id, 'dispatcher', 'node', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { setTimeout as wait } from 'node:timers/promises'
    const base = 'http://runtime:3091/agents/' + process.env.OPENBORG_TEST_AGENT
    const request = (path, method, data) => fetch(base + path, { method,
      headers: { authorization: 'Bearer ' + process.env.RUNTIME_TOKEN, ...(data ? { 'content-type': 'application/json' } : {}) },
      body: data && JSON.stringify(data) })
    const response = await request('/lease', 'POST', { mode: 'run' })
    assert.equal(response.status, 200)
    const { key } = await response.json()
    const tool = request('/tools/' + key, 'POST', { name: 'shell', command: 'sleep 1' })
    await wait(250)
    const release = await request('/lease/' + key, 'DELETE')
    assert.equal((await tool).status, 200)
    assert.equal(release.status, 204, 'Releasing a run should wait for its active tool')
  `)
  const available = await call(base + '/takeover', {})
  await call(base + '/release', { key: available.key }, { status: 204 })
}
const profilePrompt = 'Report the browser profile ID.'
const profile = (await runPrompt(base, profilePrompt)).output
assert.match(profile, /^Browser profile [0-9a-f-]{36}$/)
assert.equal((await runPrompt(base, profilePrompt)).output, profile, 'The fixture should recognize the same browser on a repeat visit')
await call(base + '/computer', { action: 'restart' })
await until(async () => (await call(base + '/computer')).status === 'running', 'computer restart')
const nextOwner = await call(base + '/takeover', {})
await websocket(sockets + '/terminal?lease=' + nextOwner.key, 'OpenBorg Fixture', 'cat /workspace/report.txt\r')
await call(base + '/release', { key: nextOwner.key }, { status: 204 })
assert.equal((await runPrompt(base, profilePrompt)).output, profile, 'Restart should preserve the Chromium session')

const second = await call('/api/agents', { name: 'Profile isolation smoke ' + Date.now() }, { status: 201 })
const secondPath = '/api/agents/' + second.id
await call(secondPath + '/computer', { action: 'start' })
await until(async () => (await call(secondPath + '/computer')).status === 'running', 'second computer readiness', 75000)
const secondProfile = (await runPrompt(secondPath, profilePrompt)).output
assert.match(secondProfile, /^Browser profile [0-9a-f-]{36}$/)
assert.notEqual(secondProfile, profile, 'Two agents must not share a Chromium session')
if (process.env.OPENBORG_TEST_RECOVERY === '1') {
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 12000 }).trim()
  const ipOf = name => docker('inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name)
  const firstGuest = 'openborg-agent-' + agent.id
  const secondGuest = 'openborg-agent-' + second.id
  const apiContainer = docker('compose', 'ps', '-q', 'api')
  const direct = (guest, url) => docker('exec', guest, 'curl', '--noproxy', '*', '--max-time', '2', '-fsS', url)
  docker('exec', '-d', secondGuest, 'node', '-e',
    "require('node:http').createServer((_,r)=>r.end('second guest')).listen(18080,'0.0.0.0'); setTimeout(()=>process.exit(),20000)")
  await until(() => {
    try { return direct(secondGuest, 'http://127.0.0.1:18080') === 'second guest' } catch { return false }
  }, 'second agent fixture listener', 6000)
  const connectionBlocked = error => [7, 28].includes(error.status)
  assert.throws(() => direct(firstGuest, 'http://' + ipOf(secondGuest) + ':18080'), connectionBlocked)
  assert.throws(() => direct(firstGuest, 'http://' + ipOf(apiContainer) + ':4080/health'), connectionBlocked)

  // A computer that is killed and then created anew, as after an upgrade, finds the lock its old browser left in
  // the profile. Chromium refuses a profile locked under another host name, and the computer stayed at starting.
  const secondRunning = async () => (await call(secondPath + '/computer')).status === 'running'
  docker('kill', secondGuest)
  const olderImage = docker('commit', secondGuest)
  docker('rm', secondGuest)
  await call(secondPath + '/computer', { action: 'start' })
  // Only a computer on an older image is replaced. A second request to start leaves one that is still coming up
  // on the current image alone.
  const created = docker('inspect', '--format', '{{.Id}}', secondGuest)
  await call(secondPath + '/computer', { action: 'start' })
  await until(secondRunning, 'a new computer over a locked browser profile', 75000)
  assert.equal(docker('inspect', '--format', '{{.Id}}', secondGuest), created, 'A second start replaced a computer that was still starting')
  // A computer stuck on an older image has nothing to keep, so the next start replaces it. That is how a fix in a
  // newer image reaches a computer that is already stuck.
  docker('rm', '-f', secondGuest)
  docker('run', '-d', '--name', secondGuest, '--label', 'org.openborg.agent=' + second.id, '--network', 'none',
    '--entrypoint', 'sleep', olderImage, 'infinity')
  assert.equal((await call(secondPath + '/computer')).status, 'starting')
  await call(secondPath + '/computer', { action: 'start' })
  await until(secondRunning, 'a stuck computer replaced by the current image', 75000)

  // A computer that keeps exiting stays at starting too. The system log says so, with the exit code and the reason
  // the computer gave on its way out, and says when a later start brought it back.
  docker('rm', '-f', secondGuest)
  docker('run', '-d', '--restart', 'unless-stopped', '--name', secondGuest, '--label', 'org.openborg.agent=' + second.id, '--network', 'none',
    '--entrypoint', 'sh', olderImage, '-c', 'echo "openborg-reason: The test browser did not start." >&2; exit 3')
  const restarting = await until(async () => {
    // Asking for the status is what makes the runtime manager look. The answer can fail while the computer is mid-exit.
    await fetch(origin + secondPath + '/computer', { headers: { cookie } })
    return (await call('/api/system-log?problems=1&agent=' + second.id)).entries.find(entry => entry.event === 'computer.restarting')
  }, 'the restart loop in the system log', 60000)
  assert.partialDeepStrictEqual(restarting, { service: 'runtime', level: 'warn', agent: second.id, exitCode: 3, message: 'The test browser did not start.' })
  assert.ok(restarting.restarts >= 1)
  await call(secondPath + '/computer', { action: 'start' })
  await until(secondRunning, 'a computer that kept exiting replaced by the current image', 75000)
  assert.equal((await call('/api/system-log?agent=' + second.id)).entries.find(entry => entry.event.startsWith('computer.')).event, 'computer.ready')
  docker('rmi', olderImage)

  // One exit is over within seconds: the browser closes, as it does when memory runs out, and Docker brings the
  // computer back with an empty desktop. Nobody sees it restarting, so the log keeps the reason.
  docker('exec', '-u', 'borgdesk', secondGuest, 'pkill', '-o', 'chromium')
  const restarted = await until(async () => {
    await fetch(origin + secondPath + '/computer', { headers: { cookie } })
    return (await call('/api/system-log?problems=1&agent=' + second.id)).entries
      .find(entry => entry.event === 'computer.restarting' && entry.message === 'The browser closed.')
  }, 'a restart that was over in seconds in the system log', 60000)
  assert.partialDeepStrictEqual(restarted, { service: 'runtime', level: 'warn', agent: second.id, restarts: 1 })
  await until(secondRunning, 'the computer back after its browser closed', 75000)

  // A service that cannot start says why in the log before it ends.
  assert.throws(() => compose('run', '--rm', '--no-deps', '-T', '-e', 'OPENBORG_PASSWORD=too-short', 'api'))
  const crashed = (await call('/api/system-log?problems=1&query=service.crashed')).entries[0]
  assert.partialDeepStrictEqual(crashed, { service: 'api', level: 'error', event: 'service.crashed', message: 'Set OPENBORG_PASSWORD to at least 16 characters' })
}

const upload = { name: 'lease-check.bin', data: Buffer.from([0, 65, 0xff, 10]).toString('base64') }
await call(base + '/files', upload, { status: 201 })
await call(base + '/files', upload, { status: 409 })
assert.ok((await call(base + '/files')).files.includes(upload.name))
assert.ok(!(await call(secondPath + '/files')).files.includes(upload.name))
await call(secondPath + '/files/' + upload.name, undefined, { status: 404 })
const attachment = await fetch(origin + base + '/files/' + upload.name, { headers: { cookie } })
assert.equal(attachment.status, 200)
assert.equal(attachment.headers.get('content-disposition'), 'attachment; filename="lease-check.bin"')
assert.deepEqual(Buffer.from(await attachment.arrayBuffer()), Buffer.from(upload.data, 'base64'))
const leaseForFiles = await call(base + '/takeover', {})
await websocket(sockets + '/terminal?lease=' + leaseForFiles.key, 'link-ready', "ln -s /etc/os-release /workspace/lease-link.txt && printf 'link-%s\\n' ready\r")
await call(base + '/release', { key: leaseForFiles.key }, { status: 204 })
await call(base + '/files/lease-link.txt', undefined, { status: 404 })

const updated = await call(secondPath + '/model', { provider: 'openai', model: 'gpt-6.2-sol' })
assert.equal(updated.provider, 'openai')
const openai = await runPrompt(secondPath, 'Check the screenshot and run a shell command.')
assert.equal(openai.output, 'OpenAI tools connected.')
assert.deepEqual(openai.activity, ['screenshot', 'shell'])

const ledger = await call('/api/billing?days=7&provider=openai&model=gpt-6.2-sol')
assert.equal(ledger.agents[0].id, second.id)
assert.equal(ledger.runs[0].id, openai.id)
const firstOpenAICall = Date.parse(ledger.runs[0].firstCallAt)
const lastOpenAICall = Date.parse(ledger.runs[0].lastCallAt)
assert.ok(firstOpenAICall < lastOpenAICall && lastOpenAICall <= Date.parse(openai.finished_at),
  'Billing and run history record the execution interval')
for (const summary of [ledger.total, ledger.agents[0], ledger.runs[0]]) {
  assert.equal(summary.calls, 3)
  assert.equal(summary.inputTokens, 420)
  assert.equal(summary.outputTokens, 60)
  assert.equal(summary.cacheRead, 120)
  assert.equal(summary.reasoningTokens, 36)
  assert.equal(summary.estimatedMicros, 1212)
}
const grokAgent = await call(secondPath + '/model', { provider: 'xai' })
assert.equal(grokAgent.model, 'grok-4.7')
const grok = await runPrompt(secondPath, 'Look at the screenshot and run a shell command with Grok.')
assert.equal(grok.output, 'Grok tools connected.')
assert.deepEqual(grok.activity, ['screenshot', 'shell'])
const grokLedger = await call('/api/billing?provider=xai')
assert.equal(grokLedger.runs[0].id, grok.id)
assert.equal(grokLedger.total.inputTokens, 420)
assert.equal(grokLedger.total.estimatedMicros, 11328)
const geminiAgent = await call(secondPath + '/model', { provider: 'gemini' })
assert.equal(geminiAgent.model, 'gemini-3.8-flash')
const gemini = await runPrompt(secondPath, 'Look at the screenshot and run a shell command with Gemini.')
assert.equal(gemini.output, 'Gemini tools connected.')
assert.deepEqual(gemini.activity, ['screenshot', 'shell'])
const geminiLedger = await call('/api/billing?provider=gemini')
assert.equal(geminiLedger.runs[0].id, gemini.id)
assert.equal(geminiLedger.total.inputTokens, 420)
assert.equal(geminiLedger.total.outputTokens, 96)
assert.equal(geminiLedger.total.reasoningTokens, 36)
await call(secondPath + '/model', { provider: 'compatible' }, { status: 400 })
await call(secondPath + '/model', { provider: 'compatible', model: 'fixture/model' })
const compatible = await runPrompt(secondPath, 'Check the screenshot through the configured endpoint.')
assert.equal(compatible.output, 'Compatible tools connected.')
assert.deepEqual(compatible.activity, ['screenshot', 'shell'])
const compatibleLedger = await call('/api/billing?provider=compatible')
assert.equal(compatibleLedger.total.inputTokens, 420)
assert.equal(compatibleLedger.total.unpriced, 3)
const routerAgent = await call(secondPath + '/model', { provider: 'openrouter', model: 'openrouter/auto' })
assert.equal(routerAgent.provider, 'openrouter')
assert.equal(routerAgent.model, 'openrouter/auto')
const routerRun = await runPrompt(secondPath, 'Look at the screenshot and run a shell command with OpenRouter.')
assert.equal(routerRun.output, 'OpenRouter tools connected.')
assert.deepEqual(routerRun.activity, ['screenshot', 'shell'])
const routerLedger = await call('/api/billing?provider=openrouter')
assert.equal(routerLedger.runs[0].id, routerRun.id)
assert.equal(routerLedger.agents[0].id, second.id)
assert.equal(routerLedger.total.inputTokens, 420)
assert.equal(routerLedger.total.unpriced, 0)
assert.equal(routerLedger.total.estimatedMicros, 2400)
const work = await call(base + '/profiles', { name: 'Work' }, { status: 201 })
await call(base + '/profiles', { name: 'work' }, { status: 409 })
await call(secondPath + '/profile', { profile: work.id }, { status: 404 })
await call(base + '/profile', { profile: work.id }, { status: 409 })
// A computer leaves when it is told to stop. One that does not is killed by Docker after ten seconds.
const stopping = performance.now()
await call(base + '/computer', { action: 'stop' })
assert.ok(performance.now() - stopping < 6000, 'Stopping the computer took ' + Math.round(performance.now() - stopping) + ' ms')
assert.equal(execFileSync('docker', ['inspect', '--format', '{{.State.ExitCode}}', 'openborg-agent-' + agent.id], { encoding: 'utf8', timeout: 12000 }).trim(),
  '0', 'A computer that is told to stop ends by itself. 137 would mean that Docker killed it.')
assert.equal((await call(base + '/profile', { profile: work.id })).active, work.id)
await call(base + '/computer', { action: 'start' })
await until(async () => (await call(base + '/computer')).status === 'running', 'named profile readiness', 75000)
const workProfile = (await runPrompt(base, profilePrompt)).output
assert.notEqual(workProfile, profile, 'Named profiles must use separate Chromium sessions')
const namedRuns = await call(base + '/runs')
// Every open workspace reads the conversation about once a second.
const conversationReads = []
for (let attempt = 0; attempt < 5; attempt++) {
  const from = performance.now()
  await call(base + '/runs')
  conversationReads.push(Math.round(performance.now() - from))
}
assert.ok(conversationReads.toSorted((a, b) => a - b)[2] < 250, 'Conversation reads took ' + conversationReads.join(', ') + ' ms')
assert.equal(namedRuns.at(-1).profile, 'Work')
await call(base + '/computer', { action: 'stop' })
await call(base + '/profile', { profile: 'default' })
await call(base + '/computer', { action: 'start' })
await until(async () => (await call(base + '/computer')).status === 'running', 'default profile readiness', 75000)
assert.equal((await runPrompt(base, profilePrompt)).output, profile, 'Switching back must restore the original session')
assert.ok((await call(base + '/files')).files.includes(upload.name), 'Restarts and profile switches should retain uploaded files')

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' })
const connection = await call('/api/vault', {
  name: 'Smoke GitHub',
  kind: 'github_app',
  connection: { clientId: 'fixture', installationId: '1001', repositories: ['example/repo'], privateKey: pem },
}, { status: 201 })
const credentialPath = '/api/vault/' + connection.id
const checked = await call('/api/vault')
assert.ok(checked.enabled)
assert.doesNotMatch(JSON.stringify(checked), /BEGIN PRIVATE KEY/)
assert.deepEqual(checked.credentials.find(item => item.id === connection.id).metadata.repositories, ['example/repo'])
const githubPrompt = 'Check whether GitHub is available.'
assert.equal((await runPrompt(base, githubPrompt)).output, 'GitHub is unavailable.')
await call(credentialPath + '/grants', { agent: agent.id, allow: true })
assert.equal((await runPrompt(base, githubPrompt)).output, 'GitHub is available.')
if (process.env.OPENBORG_TEST_RECOVERY === '1') {
  compose('exec', '-T', 'dispatcher', 'node', '--input-type=module', '-e', `
    import { useGitHub } from './apps/control/vault.ts';
    import { db } from './apps/control/db.ts';
    const [connection, agent] = process.argv.slice(1);
    for (const repository of ['unapproved/repo', 'example/repo']) {
      await useGitHub(agent, { connection, repository, operation: 'repository' }, AbortSignal.abort());
    }
    await db.end();
  `, connection.id, agent.id)
}
await call(credentialPath + '/revoke', {})
assert.equal((await runPrompt(base, githubPrompt)).output, 'GitHub is unavailable.')
await call(credentialPath + '/grants', { agent: agent.id, allow: true }, { status: 404 })
const monitoring = await call('/api/vault', {
  name: 'Smoke Monitoring', kind: 'digitalocean', cloud: { resources: ['1234'], token: 'cloud-token-smoke-secret' },
}, { status: 201 })
const cloudPath = '/api/vault/' + monitoring.id
const cloudPrompt = 'Check denied monitoring access for ' + monitoring.id + '.'
assert.equal((await runPrompt(base, cloudPrompt)).output, 'DigitalOcean is unavailable.')
await call(cloudPath + '/grants', { agent: agent.id, allow: true })
assert.equal((await runPrompt(base, cloudPrompt)).output, 'Connection, resource, or operation unavailable')
await call(cloudPath + '/revoke', {})
assert.equal((await runPrompt(base, cloudPrompt)).output, 'DigitalOcean is unavailable.')
const cloudVault = await call('/api/vault')
assert.doesNotMatch(JSON.stringify(cloudVault), /cloud-token-smoke-secret/)
assert.deepEqual(cloudVault.audit.filter(event => event.name === 'Smoke Monitoring' && event.action === 'denied')
  .map(event => event.detail), ['droplet'], 'Denied requests only audit the recognized operation')
const history = (await call('/api/vault')).audit.filter(event => event.name === 'Smoke GitHub')
assert.deepEqual(history.map(event => [event.action, event.detail]), [
  ['revoked', null],
  ...(process.env.OPENBORG_TEST_RECOVERY === '1' ? [['failed', 'repository example/repo'], ['denied', 'repository']] : []),
  ['granted', null], ['created', null],
])

await call(base + '/computer', { action: 'stop' })
const oneTimeName = 'Smoke scheduled run'
const oneTime = await call('/api/automations', {
  name: oneTimeName, agent: agent.id, profile: 'default', prompt: profilePrompt,
  kind: 'once', when: new Date(Date.now() + 2200).toISOString(),
}, { status: 201 })
const scheduled = await until(async () => {
  const list = await call('/api/automations')
  return list.history.find(item => item.name === oneTimeName && item.status === 'completed')
}, 'background scheduled run', 120000)
assert.equal(scheduled.source, 'schedule')
assert.equal((await call(base + '/computer')).status, 'running')
assert.equal((await call('/api/automations')).automations.find(item => item.id === oneTime.id).next_run_at, null)

const cron = await call('/api/automations', {
  name: 'Recurring smoke', agent: agent.id, prompt: profilePrompt, kind: 'cron', cron: '0 8 * * *', timezone: 'Europe/Budapest',
}, { status: 201 })
const cronPath = '/api/automations/' + cron.id
assert.equal((await call(cronPath + '/pause', { paused: true })).paused, true)
await call(cronPath + '/run', {}, { status: 409 })
assert.equal((await call(cronPath + '/pause', { paused: false })).paused, false)

const hook = await call('/api/automations', {
  name: 'Webhook smoke', agent: agent.id, prompt: profilePrompt, kind: 'webhook',
}, { status: 201 })
const hookPath = origin + '/api/hooks/' + hook.id
const trigger = (authorization) => fetch(hookPath, { method: 'POST', headers: { authorization, 'idempotency-key': 'this-delivery' } })
assert.equal((await trigger('Bearer unauthorized')).status, 401)
const delivery = await trigger('Bearer ' + hook.webhookToken)
assert.equal(delivery.status, 200)
const accepted = await delivery.json()
assert.ok(accepted.run)
const duplicate = await (await trigger('Bearer ' + hook.webhookToken)).json()
assert.equal(duplicate.duplicate, true)
assert.equal(duplicate.run, accepted.run)
await until(async () => (await call(base + '/runs')).find(item => item.id === accepted.run && item.status === 'completed'), 'webhook run completion')
// A routine runs with nobody there to answer, so it is not offered the question tool. The fixture refuses one that is.
const unattended = await call('/api/automations', {
  name: 'Question routine smoke', agent: agent.id, prompt: 'Run the routine question fixture.', kind: 'webhook',
}, { status: 201 })
const unattendedRun = await (await fetch(origin + '/api/hooks/' + unattended.id, {
  method: 'POST', headers: { authorization: 'Bearer ' + unattended.webhookToken, 'idempotency-key': 'question-routine' },
})).json()
await until(async () => (await call(base + '/runs')).find(item =>
  item.id === unattendedRun.run && item.output === 'A routine has nobody to ask.'), 'a routine without the question tool')

const notificationName = 'Notification revocation smoke'
const slack = await call('/api/vault', {
  name: 'CI Slack', kind: 'slack_bot',
  slack: { token: 'xoxb-fake-fixture-token', channels: ['C0123456789'], notifications: true },
}, { status: 201 })
const slackGrants = '/api/vault/' + slack.id + '/grants'
await call(slackGrants, { agent: agent.id, allow: true })
assert.equal((await call('/api/automations/notification-options?agent=' + agent.id))[0].id, slack.id)
const notify = await call('/api/automations', {
  name: notificationName, agent: agent.id, prompt: profilePrompt, kind: 'webhook',
  notification: { credential: slack.id, channel: 'C0123456789' },
}, { status: 201 })
// Revoke before queuing to exercise the outbox without calling the real Slack API.
await call(slackGrants, { agent: agent.id, allow: false })
await call('/api/automations/' + notify.id + '/run', {})
const notice = await until(async () => {
  return (await call('/api/automations')).history.find(item => item.name === notificationName && item.notification_state === 'failed')
}, 'notification permission check')
assert.equal(notice.status, 'completed')
assert.equal(notice.notification_error, 'Slack grant no longer available')

const sendCredential = await call('/api/vault', {
  name: 'Approval smoke', kind: 'slack_bot',
  slack: { token: 'xoxb-approved-message-fixture', channels: ['C0123456789'], messages: true },
}, { status: 201 })
assert.deepEqual(await call('/api/vault/' + sendCredential.id + '/test', {}), { ready: true })
const sendGrant = '/api/vault/' + sendCredential.id + '/grants'
const sendPrompt = 'Propose a Slack message using ' + sendCredential.id + '.'
assert.equal((await runPrompt(base, sendPrompt)).output, 'Slack send is unavailable.')
await call(sendGrant, { agent: agent.id, allow: true })
const getRun = async id => (await call(base + '/runs')).find(item => item.id === id)
const requestMessage = async () => {
  const task = await call(base + '/runs', { prompt: sendPrompt }, { status: 201 })
  const pending = await until(async () => {
    const run = await getRun(task.id)
    return run?.approval?.status === 'pending' && run.approval
  }, 'Slack approval')
  assert.deepEqual(pending, {
    status: 'pending', connection: 'Approval smoke', channel: 'C0123456789', message: 'OpenBorg approved message',
  })
  return { id: task.id, path: base + '/runs/' + task.id + '/approval' }
}
const approved = await requestMessage()
await call(secondPath + '/runs/' + approved.id + '/approval', { decision: 'allow' }, { status: 409 })
await call(approved.path, { decision: 'allow' }, { status: 204 })
await call(approved.path, { decision: 'allow' }, { status: 409 })
const sent = await until(async () => {
  const run = await getRun(approved.id)
  return run?.status === 'completed' && run
}, 'approved message completion')
assert.equal(sent.approval.status, 'sent')
assert.equal(sent.output, 'Slack confirmed delivery.')

const revoked = await requestMessage()
await call(sendGrant, { agent: agent.id, allow: false })
await call(revoked.path, { decision: 'allow' }, { status: 204 })
await until(async () => (await getRun(revoked.id))?.status === 'completed', 'revoked message completion')
assert.equal((await getRun(revoked.id)).approval.status, 'failed')

const longTask = await call(base + '/runs', { prompt: 'Start the emergency stop fixture.' }, { status: 201 })
await until(async () => (await call(base + '/files')).files.includes('halt-started'), 'worker process is running')
assert.equal((await call(base + '/halt', {})).haltState, 'halted')
await until(async () => (await getRun(longTask.id))?.status === 'cancelled', 'emergency cancellation')
assert.equal((await call(base + '/computer')).status, 'stopped')
await call(base + '/computer', { action: 'start' }, { status: 409 })
await call(base + '/takeover', {}, { status: 409 })
await call(base + '/runs', { prompt: profilePrompt }, { status: 409 })
await call(cronPath + '/run', {}, { status: 409 })
const blockedHook = await fetch(hookPath, {
  method: 'POST', headers: { authorization: 'Bearer ' + hook.webhookToken, 'idempotency-key': 'blocked-while-halted' },
})
assert.equal(blockedHook.status, 409)
const deferredTime = new Date(Date.now() + 2000).toISOString()
const deferred = await call('/api/automations', {
  name: 'Deferred emergency-stop schedule', agent: agent.id, prompt: profilePrompt, kind: 'once', when: deferredTime,
}, { status: 201 })
await wait(3200)
assert.equal((await call(base + '/computer')).haltState, 'halted')
assert.equal((await call('/api/automations')).automations.find(item => item.id === deferred.id).next_run_at, deferredTime)
await call('/api/automations/' + deferred.id + '/pause', { paused: true })
assert.equal((await call(secondPath + '/computer')).status, 'running')
assert.equal((await call(base + '/resume', {})).haltState, 'enabled')
await call(base + '/computer', { action: 'start' })
await until(async () => (await call(base + '/computer')).status === 'running', 'explicit resume and restart', 75000)
const recoveredFiles = (await call(base + '/files')).files
assert.ok(recoveredFiles.includes('report.txt'))
assert.ok(!recoveredFiles.includes('halt-finished'))
assert.equal((await runPrompt(base, profilePrompt)).output, profile)

if (process.env.OPENBORG_TEST_RECOVERY === '1') {
  const guestRunning = id => execFileSync('docker', [
    'inspect', '--format', '{{.State.Running}}', 'openborg-agent-' + id,
  ], { encoding: 'utf8', timeout: 12000 }).trim() === 'true'
  // The runtime manager fails, rather than stopping, so it has no chance to stop the computers.
  compose('kill', 'runtime')
  assert.ok(guestRunning(agent.id), 'The guest should outlive the runtime manager for this check')
  await call(base + '/halt', {}, { status: 503 })
  assert.equal((await call(base + '/computer')).haltState, 'stopping')
  compose('restart', 'api')
  await until(() => fetch(origin + '/health').then(response => response.ok).catch(() => false), 'API after restart')
  assert.equal((await call(base + '/computer')).haltState, 'stopping')
  await call(base + '/resume', {}, { status: 409 })
  await call(base + '/runs', { prompt: profilePrompt }, { status: 409 })
  await assert.rejects(websocket(sockets + '/watch', 'RFB 003.'), /403/)
  compose('up', '-d', '--wait', 'runtime')
  await until(async () => (await call(base + '/computer')).haltState === 'halted', 'pending emergency stop after restart')
  assert.equal(guestRunning(agent.id), false)
  assert.ok(guestRunning(second.id), 'The other guest should continue running')
  await call(base + '/resume', {})
  console.log('Emergency stop recovered across API and runtime manager restarts')

  // A new limit reaches a computer that exists when it is next started, without a new computer. Applying it restarts
  // the runtime manager, which stops the running computers on its way out.
  const limits = id => execFileSync('docker', [
    'inspect', '--format', '{{.Id}} {{.HostConfig.Memory}} {{.HostConfig.NanoCpus}}', 'openborg-agent-' + id,
  ], { encoding: 'utf8', timeout: 12000 }).trim()
  const [firstComputer] = limits(agent.id).split(' '), [secondComputer] = limits(second.id).split(' ')
  const standard = ' ' + 1536 * 2 ** 20 + ' 2000000000', larger = ' ' + 2048 * 2 ** 20 + ' 1500000000'
  assert.equal(limits(second.id), secondComputer + standard)
  execFileSync('docker', ['compose', '-f', 'docker-compose.yml', '-f', 'tests/compose.yml', 'up', '-d', '--wait', 'runtime'], {
    encoding: 'utf8', timeout: 90000, env: { ...process.env, OPENBORG_COMPUTER_MEMORY_MB: '2048', OPENBORG_COMPUTER_CPUS: '1.5' },
  })
  assert.equal(guestRunning(second.id), false, 'The computers stop with the runtime manager')
  await call(base + '/computer', { action: 'start' })
  await call(secondPath + '/computer', { action: 'start' })
  assert.equal(limits(agent.id), firstComputer + larger)
  assert.equal(limits(second.id), secondComputer + larger, 'The same computer starts with the new limits')
  assert.ok(guestRunning(second.id))
  await until(async () => (await call(base + '/computer')).status === 'running', 'the computer with its new limits', 75000)
  assert.equal((await call(base + '/computer')).usage.memoryLimit, 2048 * 2 ** 20)
  compose('up', '-d', '--wait', 'runtime')
  assert.equal(guestRunning(second.id), false, 'The computers stop with the runtime manager again')
  await call(secondPath + '/computer', { action: 'start' })
  assert.equal(limits(second.id), secondComputer + standard)
  await call(base + '/computer', { action: 'start' })
  assert.equal(limits(agent.id), firstComputer + standard)
  await call(base + '/computer', { action: 'stop' })
  console.log('Computer memory and processor limits follow the setting')

  // All running computers together get no more than the budget. Room for one 1.5 GB computer: the second is refused
  // with what runs, and a routine for it waits without using up its attempts until the first one stops.
  execFileSync('docker', ['compose', '-f', 'docker-compose.yml', '-f', 'tests/compose.yml', 'up', '-d', '--wait', 'runtime'], {
    encoding: 'utf8', timeout: 90000, env: { ...process.env, OPENBORG_COMPUTERS_MEMORY_MB: '2048' },
  })
  await call(secondPath + '/computer', { action: 'start' })
  assert.equal((await call(base + '/computer', { action: 'start' }, { status: 507 })).error,
    'Not enough memory for this computer. 1 running computer has 1,536 MB of the 2,048 MB all computers may use, and this one needs 1,536 MB. Stop a computer, or raise OPENBORG_COMPUTERS_MEMORY_MB.')
  assert.equal(guestRunning(agent.id), false)
  assert.equal((await call('/api/usage')).host.budget, 2048 * 2 ** 20)
  await call(base + '/memory', { megabytes: 3072 }, { status: 400 })
  const budgetName = 'Routine waiting for memory'
  await call('/api/automations', {
    name: budgetName, agent: agent.id, prompt: profilePrompt, kind: 'once', when: new Date(Date.now() + 1500).toISOString(),
  }, { status: 201 })
  const budgetRun = () => call('/api/automations').then(list => list.history.find(item => item.name === budgetName))
  const waiting = await until(async () => (await budgetRun())?.error?.startsWith('Waiting for memory. Not enough memory') && budgetRun(), 'a routine waiting for memory', 60000)
  await wait(31000)
  const stillWaiting = await budgetRun()
  assert.equal(stillWaiting.run_id, waiting.run_id)
  assert.match(stillWaiting.status, /^(queued|running)$/)
  assert.ok(stillWaiting.ready_attempts <= 1, 'Waiting for memory uses up no attempts')
  await call(secondPath + '/computer', { action: 'stop' })
  const done = await until(async () => (await budgetRun())?.status === 'completed' && budgetRun(), 'the routine after memory was freed', 120000)
  assert.equal((await getRun(done.run_id)).output, profile)
  assert.match(compose('logs', '--no-color', 'runtime'), /computer\.memory-budget/)
  await call(base + '/computer', { action: 'stop' })
  compose('up', '-d', '--wait', 'runtime')
  console.log('Running computers stay within the memory budget, and a task waits for room')

  const restartDispatcher = () => compose('up', '-d', 'dispatcher')
  compose('stop', 'dispatcher')
  assert.match(sendCredential.id, /^[a-f0-9-]{36}$/)
  const retentionMarker = 'retention-fixture-' + sendCredential.id
  compose('exec', '-T', 'db', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'openborg', '-c', `
    INSERT INTO vault_audit (action, credential_id, detail, created_at)
    SELECT 'fixture_expired', '${sendCredential.id}', '${retentionMarker}', now() - interval '31 days'
    FROM generate_series(1, 1001);
    INSERT INTO vault_audit (action, credential_id, detail, created_at)
    VALUES ('fixture_recent', '${sendCredential.id}', '${retentionMarker}', now() - interval '29 days')
  `)
  const offlineName = 'Schedule due with the dispatcher offline'
  const schedule = await call('/api/automations', {
    name: offlineName, agent: agent.id, prompt: profilePrompt, kind: 'once',
    when: new Date(Date.now() + 2200).toISOString(),
  }, { status: 201 })
  await call(base + '/computer', { action: 'stop' })
  compose('stop', 'api', 'db')
  await wait(2500)
  compose('up', '-d', '--wait', 'api', 'dispatcher')
  await until(async () => {
    const { credentials, audit } = await call('/api/vault')
    assert.ok(credentials.some(item => item.id === sendCredential.id))
    const markers = audit.filter(item => item.detail === retentionMarker).map(item => item.action)
    return markers.length === 1 && markers[0] === 'fixture_recent'
  }, 'expired Vault audit backlog cleared after restart', 15000)
  const catchup = await until(async () => {
    const list = await call('/api/automations')
    return list.history.find(item => item.name === offlineName && item.status === 'completed')
  }, 'missed scheduled occurrence after service restart', 120000)
  assert.equal((await getRun(catchup.run_id)).output, profile)
  assert.equal((await call('/api/automations')).automations.find(item => item.id === schedule.id).next_run_at, null)

  await call(sendGrant, { agent: agent.id, allow: true })
  const name = 'Slack lost receipt recovery'
  const automation = await call('/api/automations', {
    name, agent: agent.id, prompt: 'Propose a lost-receipt Slack message using ' + sendCredential.id + '.', kind: 'webhook',
  }, { status: 201 })
  const webhook = key => fetch(origin + '/api/hooks/' + automation.id, {
    method: 'POST', headers: { authorization: 'Bearer ' + automation.webhookToken, 'idempotency-key': key },
  })
  const kicked = await webhook('first')
  assert.equal(kicked.status, 200)
  const { run } = await kicked.json()
  await until(async () => (await getRun(run))?.approval?.status === 'pending', 'recovery approval')
  await call(base + '/runs/' + run + '/approval', { decision: 'allow' }, { status: 204 })
  const observedSends = () => Number(compose('exec', '-T', 'claude-fixture', 'node', '--input-type=module', '-e',
    "const r=await fetch('http://localhost:8080/slack/recovery-observations'); console.log((await r.json()).lostSlackRequests)"))
  await until(() => observedSends() === 1, 'Slack has received a write with no receipt', 10000)
  compose('kill', '-s', 'SIGKILL', 'dispatcher')
  restartDispatcher()
  await until(async () => (await getRun(run))?.review_reason === 'slack_message', 'uncertain send marked for review')
  const interrupted = await getRun(run)
  assert.equal(interrupted.status, 'interrupted')
  assert.equal(interrupted.approval.status, 'uncertain')
  assert.equal((await call(base + '/computer')).status, 'stopped', 'the old desktop stopped before the run was recovered')
  const rejected = await webhook('second')
  assert.equal(rejected.status, 409)
  assert.deepEqual(await (await webhook('first')).json(), { duplicate: true, run }, 'dedup survives restart and the review hold')
  await call('/api/automations/' + automation.id + '/run', {}, { status: 409 })
  const list = await call('/api/automations')
  assert.equal(list.automations.find(item => item.id === automation.id).review_run, run)
  assert.equal(list.history.filter(item => item.name === offlineName).length, 1)
  assert.equal(observedSends(), 1)
  await call(secondPath + '/runs/' + run + '/review', {}, { status: 409 })
  await call(base + '/runs/' + run + '/review', {}, { status: 204 })
  assert.ok((await getRun(run)).reviewed_at)
  assert.equal((await call('/api/automations')).automations.find(item => item.id === automation.id).review_run, null)
  assert.equal(observedSends(), 1, 'acknowledging the review does not resend the write')
  await call('/api/automations/' + automation.id + '/pause', { paused: true })
}
const reportBook = await call('/api/vault', {
  name: 'Scheduled report spreadsheet', kind: 'google_sheets',
  google: {
    resources: ['sheet_workflow|Report!A1:B2'], allowWrites: true, allowModelProcessing: true,
    clientId: 'fixture-oauth-client.apps.googleusercontent.com', clientSecret: 'fixture-google-oauth-secret',
    refreshToken: 'sheet-update-fixture-token',
  },
}, { status: 201 })
await call('/api/vault/' + reportBook.id + '/grants', { agent: agent.id, allow: true })
await call(sendGrant, { agent: agent.id, allow: true })
const workflowName = 'Scheduled Sheets and Slack report'
const scheduledReport = await call('/api/automations', {
  name: workflowName, agent: agent.id, kind: 'once', when: new Date(Date.now() + 2200).toISOString(),
  prompt: 'Run the report using Sheets ' + reportBook.id + ' and Slack ' + sendCredential.id + '.',
}, { status: 201 })
const reportRun = await until(async () => {
  const history = (await call('/api/automations')).history
  return history.find(item => item.name === workflowName)?.run_id
}, 'scheduled report run', 60000)
const reportApproval = base + '/runs/' + reportRun + '/approval'
const sheetChange = await until(async () => {
  const run = await getRun(reportRun)
  return run?.sheet_approval?.status === 'pending' && run.sheet_approval
}, 'scheduled Sheets approval', 75000)
assert.deepEqual(sheetChange.rows, [['Total', 5]])
assert.equal(sheetChange.resource, 'sheet_workflow|Report!A1:B2')
await call(reportApproval, { decision: 'allow' }, { status: 409 })
await call(reportApproval, { kind: 'sheets', decision: 'allow' }, { status: 204 })
await call(reportApproval, { kind: 'sheets', decision: 'allow' }, { status: 409 })
const slackReport = await until(async () => {
  const run = await getRun(reportRun)
  return run?.approval?.status === 'pending' && run
}, 'Slack approval after Sheet update')
assert.equal(slackReport.sheet_approval.status, 'sent')
assert.equal(slackReport.approval.message, 'The scheduled sheet total is now 5.')
await call(reportApproval, { kind: 'slack', decision: 'allow' }, { status: 204 })
await until(async () => (await getRun(reportRun))?.status === 'completed', 'scheduled workflow completion')
const verifiedReport = await verifyConnectedWorkflow(call, scheduledReport.id, {
  resource: 'sheet_workflow|Report!A1:B2', rows: [['Total', 5]],
  channel: 'C0123456789', message: 'The scheduled sheet total is now 5.',
})
assert.equal(verifiedReport.output, 'Sheet updated and Slack confirmed.')

const slackMember = 'U0123456789'
const chatBinding = { credential: sendCredential.id, channel: 'C0123456789', users: [slackMember] }
await call(secondPath + '/slack', chatBinding, { status: 403 })
assert.deepEqual(await call(base + '/slack', chatBinding), { connected: true })
await call(sendGrant, { agent: second.id, allow: true })
await call(secondPath + '/slack', chatBinding, { status: 409 })
const slackEvent = (eventId, text, ts, fields = {}) => ({
  type: 'event_callback', team_id: 'T0123456789', event_id: eventId,
  event: { type: 'app_mention', user: slackMember, channel: chatBinding.channel, text: '<@U9999999999> ' + text, ts, ...fields },
})
async function slackCallback(event, { stale = false, altered = false, workspace = '', secret = 'openborg-slack-fixture-signing-key' } = {}) {
  const body = JSON.stringify(event, null, 1)
  const timestamp = String(Math.floor(Date.now() / 1000) - (stale ? 360 : 0))
  const signature = 'v0=' + createHmac('sha256', secret)
    .update('v0:' + timestamp + ':' + body).digest('hex')
  return fetch(origin + '/api/slack/events' + (workspace ? '/' + workspace : ''), {
    method: 'POST', body: altered ? body + ' ' : body, headers: {
      'content-type': 'application/json', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature,
    },
  })
}
const challenge = { type: 'url_verification', challenge: 'slack-fixture-challenge' }
assert.equal((await slackCallback(challenge, { stale: true })).status, 401)
assert.equal((await slackCallback(challenge, { altered: true })).status, 401)
assert.deepEqual(await (await slackCallback(challenge)).json(), { challenge: challenge.challenge })
const firstThread = '1795950000.000001'
const firstSlack = slackEvent('Ev000000001', 'Slack first fixture', firstThread)
const followSlack = slackEvent('Ev000000002', 'Slack continued fixture', '1795950000.000002', { thread_ts: firstThread })
const separateSlack = slackEvent('Ev000000003', 'Slack isolated fixture', '1795950000.000003')
for (const event of [
  slackEvent('Ev000000004', 'Ignore other user', firstThread, { user: 'U9999999999' }),
  slackEvent('Ev000000005', 'Ignore other channel', firstThread, { channel: 'C9999999999' }),
  slackEvent('Ev000000006', 'Ignore bot', firstThread, { bot_id: 'B0123456789' }),
  firstSlack, firstSlack,
]) assert.equal((await slackCallback(event)).status, 200)
await until(async () => (await call(base + '/runs')).some(run => run.slack_user && run.slack_reply === 'sent'), 'first Slack reply')
await call(base + '/slack', { ...chatBinding, users: [slackMember, 'U2222222222'] })
const reactEvent = (id, type, reaction, ts, event_ts) => ({
  type: 'event_callback', event_id: id, team_id: 'T0123456789',
  event: { type, user: slackMember, reaction, item: { type: 'message', channel: chatBinding.channel, ts }, event_ts },
})
for (const event of [
  reactEvent('Ev000000015', 'reaction_added', 'thumbsup', '1795951000.000001', '1795951000.000010'),
  reactEvent('Ev000000016', 'reaction_removed', 'heart', firstThread, '1795951000.000012'),
  reactEvent('Ev000000017', 'reaction_added', 'heart', firstThread, '1795951000.000011'),
  reactEvent('Ev000000018', 'reaction_added', 'eyes', '1795951000.000003', '1795951000.000011'),
]) assert.equal((await slackCallback(event)).status, 200)
for (const event of [followSlack, separateSlack]) assert.equal((await slackCallback(event)).status, 200)
const slackRuns = await until(async () => {
  const runs = (await call(base + '/runs')).filter(run => run.slack_user)
  return runs.length === 3 && runs.every(run => run.slack_reply === 'sent') && runs
}, 'authorized Slack tasks and threaded replies', 90000)
assert.deepEqual(slackRuns.map(run => [run.slack_user, run.status, run.output]), [
  [slackMember, 'completed', 'Slack first reply'],
  [slackMember, 'completed', 'Slack continued reply'],
  [slackMember, 'completed', 'Slack isolated reply'],
])
const reactPrompt = 'Slack react fixture'
assert.equal((await slackCallback(slackEvent('Ev000000019', reactPrompt, '1795950000.000006'))).status, 200)
const reacted = await until(async () => (await call(base + '/runs')).find(run =>
  run.prompt === reactPrompt && run.slack_reply === 'sent'), 'agent reaction and reply')
assert.deepEqual(reacted.activity, ['slack_react','slack_react'])
assert.ok((await call('/api/vault')).audit.some(entry => entry.detail === 'reaction C0123456789' && entry.action === 'used'))
assert.equal(reacted.output, 'Slack confirmed the reaction.')
// A task from Slack uses the agent's team like one from the workspace: with the owner's grant it messages another agent.
const teamGrant = { action: 'grant', sender: agent.id, recipient: second.id, delegate: false }
await call('/api/teamwork', { ...teamGrant, message: true }, { status: 204 })
const teamPrompt = 'Team message fixture ' + second.id + '.'
assert.equal((await slackCallback(slackEvent('Ev000000021', teamPrompt, '1795950000.000008'))).status, 200)
const messaged = await until(async () => (await call(base + '/runs')).find(run =>
  run.prompt === teamPrompt && run.slack_reply === 'sent'), 'a team message from a Slack task')
assert.match(messaged.output, /^Sent message /)
assert.deepEqual((await call('/api/teamwork/' + second.id)).map(item => [item.kind, item.sender, item.content]),
  [['message', agent.id, 'A message sent for a Slack task.']])
await call('/api/teamwork', { ...teamGrant, message: false }, { status: 204 })
// A Slack task that ends with a question posts the question and its answers in the thread. The fixture accepts no
// other reply there.
assert.equal((await slackCallback(slackEvent('Ev000000020', 'Run the question fixture.', '1795950000.000007'))).status, 200)
const askedInSlack = await until(async () => (await call(base + '/runs')).find(run =>
  run.slack_user && run.question && run.slack_reply === 'sent'), 'a question posted in the Slack thread')
assert.deepEqual(askedInSlack.question.options, ['The March report', 'The April report'])

const sharePath = base + '/runs/' + reacted.id + '/slack-file'
const fileForShare = Buffer.from(upload.data, 'base64')
assert.deepEqual(await call(sharePath, { name: upload.name }), {
  name: upload.name, size: fileForShare.length, channel: chatBinding.channel,
  digest: createHash('sha256').update(fileForShare).digest('hex'),
})
await call(sharePath, { name: upload.name, digest: '0'.repeat(64) }, { status: 409 })
await call(secondPath + '/runs/' + reacted.id + '/slack-file', { name: upload.name }, { status: 404 })

const stopThread = '1795950000.000005'
const livePrompt = 'Slack stop fixture'
assert.equal((await slackCallback(slackEvent('Ev000000008', livePrompt, stopThread))).status, 200)
const stoppable = await until(async () => (await call(base + '/runs')).find(run =>
  run.prompt === livePrompt && run.activity.includes('shell')), 'Slack run is working')
const stoppedEvent = (id, fields = {}, team = 'T0123456789') => ({
  type: 'event_callback', team_id: team, event_id: id,
  event: {
    type: 'agent_session_stopped', channel: chatBinding.channel, user: slackMember, thread_ts: stopThread,
    event_ts: (Date.now() / 1000 + 1).toFixed(6), streaming_message_ts: [], ...fields,
  },
})
for (const event of [
  stoppedEvent('Ev000000009', { user: 'U9999999999' }),
  stoppedEvent('Ev000000010', { thread_ts: firstThread }),
  stoppedEvent('Ev000000011', {}, 'T9999999999'),
  stoppedEvent('Ev000000012', { event_ts: '1795750000.000000' }),
]) assert.equal((await slackCallback(event)).status, 200)
assert.equal((await getRun(stoppable.id)).cancel_requested, false)
const stopEvent = stoppedEvent('Ev000000013')
assert.equal((await slackCallback(stopEvent, { altered: true })).status, 401)
assert.equal((await slackCallback(stopEvent)).status, 200)
assert.equal((await slackCallback(stopEvent)).status, 200)
await until(async () => (await getRun(stoppable.id))?.slack_reply === 'sent', 'Slack status cleared and cancellation reply sent')
assert.equal((await getRun(stoppable.id)).status, 'cancelled')

if (process.env.OPENBORG_TEST_RECOVERY === '1') {
  const prompt = 'Slack recovery fixture'
  assert.equal((await slackCallback(slackEvent('Ev000000007', prompt, '1795950000.000004'))).status, 200)
  const pending = await until(async () => (await call(base + '/runs')).find(run =>
    run.prompt === prompt && run.activity.includes('shell')), 'Slack model called before restart')
  compose('kill', '-s', 'SIGKILL', 'dispatcher')
  compose('up', '-d', 'dispatcher')
  await until(async () => (await getRun(pending.id))?.slack_reply === 'sent', 'Slack recovery reply sent')
  assert.equal((await getRun(pending.id)).status, 'interrupted')
}
assert.deepEqual(await call(base + '/slack', { disconnect: true }), { connected: false })

const firstSecret = 'openborg-first-workspace-signing-key'
const secondSecret = 'openborg-second-workspace-signing-key'
const settingsPath = '/api/settings/slack'
const otherSlack = await call('/api/vault', {
  name: 'Second fixture bot', kind: 'slack_bot',
  slack: { token: 'xoxb-second-workspace-fixture', channels: ['C0123456789'], messages: true },
}, { status: 201 })
await call('/api/vault/' + otherSlack.id + '/grants', { agent: second.id, allow: true })
const alternateSlack = await call('/api/vault', {
  name: 'Alternate first workspace credential', kind: 'slack_bot',
  slack: { token: 'xoxb-approved-message-fixture', channels: ['C0123456789'] },
}, { status: 201 })
await call(base + '/slack', chatBinding)
await call(settingsPath, { name: 'Wrong legacy credential', credential: alternateSlack.id, secret: firstSecret }, { status: 409 })
const workspaceA = await call(settingsPath, { name: 'First workspace', credential: sendCredential.id, secret: firstSecret }, { status: 201 })
const workspaceB = await call(settingsPath, { name: 'Second workspace', credential: otherSlack.id, secret: secondSecret }, { status: 201 })
assert.equal(workspaceA.team_id, 'T0123456789')
assert.equal(workspaceB.team_id, 'T2222222222')
const registered = await call(settingsPath)
assert.equal(registered.workspaces.length, 2)
assert.ok(!JSON.stringify(registered).includes(firstSecret))
assert.ok(!JSON.stringify(registered).includes(secondSecret))
assert.deepEqual(await (await slackCallback(challenge, { workspace: workspaceB.id, secret: secondSecret })).json(), { challenge: challenge.challenge })
assert.equal((await slackCallback(challenge, { workspace: workspaceB.id, secret: firstSecret })).status, 401)
await call(base + '/slack', chatBinding)
await call(secondPath + '/slack', { ...chatBinding, credential: otherSlack.id })
const fromFirst = slackEvent('Ev000000014', 'Slack isolated fixture', '1795950000.000003')
assert.equal((await slackCallback(fromFirst, { workspace: workspaceB.id, secret: secondSecret })).status, 200)
assert.equal((await slackCallback(fromFirst)).status, 200)
assert.equal((await slackCallback(fromFirst, { workspace: workspaceA.id, secret: firstSecret })).status, 200)
await until(async () => (await call(base + '/runs')).some(run =>
  run.prompt === 'Slack isolated fixture' && run.slack_reply === 'sent' && !slackRuns.some(prior => prior.id === run.id)),
'registered Slack workspace task delivered')
assert.equal((await call(secondPath + '/runs')).filter(run => run.slack_user).length, 0)
await call(settingsPath + '/' + workspaceA.id + '/disconnect', {}, { status: 204 })
await call(settingsPath + '/' + workspaceB.id + '/disconnect', {}, { status: 204 })
assert.equal((await call(base + '/slack')).binding, null)
assert.equal((await call(secondPath + '/slack')).binding, null)
assert.equal((await slackCallback(challenge, { workspace: workspaceA.id, secret: firstSecret })).status, 404)

const retainedSession = cookie
await call('/api/login', { password })
const signedOutViewer = new WebSocket(origin.replace(/^http/, 'ws') + sockets + '/watch', {
  headers: { origin, cookie },
})
try {
  const [banner] = await once(signedOutViewer, 'message', { signal: AbortSignal.timeout(10000) })
  assert.match(banner.toString(), /^RFB 003\./)
  await Promise.all([
    call('/api/logout', {}, { status: 204 }),
    once(signedOutViewer, 'close', { signal: AbortSignal.timeout(10000) }),
  ])
} finally {
  signedOutViewer.terminate()
  cookie = retainedSession
}
await websocket(sockets + '/watch', 'RFB 003.')

await call(secondPath + '/computer', { action: 'stop' })
await call(base + '/computer', { action: 'stop' })
console.log('Passed authenticated VNC, private takeover, terminal, tool execution, isolated browser and workspace persistence, and automation checks')
