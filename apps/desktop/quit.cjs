'use strict'

const { readFileSync, writeFileSync } = require('node:fs')
const { docker, localPassword, localProject } = require('./local.cjs')

// What the app does with an OpenBorg on this computer when the owner quits: ask, stop its agents' computers, stop
// OpenBorg, or leave it running. A server elsewhere is never touched.
const quitChoices = ['ask', 'computers', 'openborg', 'nothing']
const quitLabels = { ask: 'Ask', computers: 'Stop agents’ computers', openborg: 'Stop OpenBorg', nothing: 'Keep running' }

// The remembered choice, in a small file of the app's own. A file that is missing or unreadable means ask.
function quitChoice(file, { read = path => readFileSync(path, 'utf8'), write = (path, text) => writeFileSync(path, text, { mode: 0o600 }) } = {}) {
  const saved = () => {
    try {
      const choice = JSON.parse(read(file)).onQuit
      return quitChoices.includes(choice) ? choice : 'ask'
    } catch {
      return 'ask'
    }
  }
  return {
    get: saved,
    set(choice) {
      if (!quitChoices.includes(choice)) throw new Error('Unknown choice for quitting: ' + choice)
      write(file, JSON.stringify({ onQuit: choice }) + '\n')
    },
  }
}

// The ports of the OpenBorgs on this computer the app knows: its own, the one whose keys it keeps, and the one open in
// the workspace window when that is on this computer. Each is named once.
function localPorts({ own, installation, workspace }) {
  const ports = [own?.port, installation?.port, workspace && ['localhost', '127.0.0.1', '[::1]'].includes(workspace.hostname) ? workspace.port || '80' : undefined]
  return [...new Set(ports.filter(port => /^[0-9]{1,5}$/.test(String(port ?? ''))).map(String))]
}

// Which of them answer, so the owner is asked only about an OpenBorg that runs.
async function runningPorts(ports, request = fetch) {
  const answers = await Promise.all(ports.map(port => request('http://localhost:' + port + '/health', { signal: AbortSignal.timeout(1500) })
    .then(response => response.ok, () => false)))
  return ports.filter((_port, index) => answers[index])
}

// Signs in to the OpenBorg on this port and stops each running computer through it, as the owner's Stop does, so the
// computer stays off when OpenBorg starts again. A computer that a task or a takeover holds is left running. Resolves
// to the names of those, or to a sentence when OpenBorg could not be asked.
async function stopComputers(port, password, request = fetch) {
  const origin = 'http://localhost:' + port
  let cookie
  const call = async (path, body) => {
    const response = await request(origin + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { origin, ...(cookie && { cookie }), ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    cookie ??= response.headers.get('set-cookie')?.split(';')[0]
    return response
  }
  try {
    if (!(await call('/api/login', { password })).ok) return { problem: 'OpenBorg on port ' + port + ' did not accept the app’s sign-in.' }
    const load = await call('/api/usage')
    if (!load.ok) return { problem: 'OpenBorg on port ' + port + ' did not say which computers run.' }
    const { agents } = await load.json()
    const busy = []
    for (const agent of Array.isArray(agents) ? agents : []) {
      const stopped = await call('/api/agents/' + encodeURIComponent(agent.id) + '/computer', { action: 'stop' })
      if (!stopped.ok) busy.push(String(agent.name ?? agent.id))
    }
    await call('/api/logout', {}).catch(() => {})
    return { busy }
  } catch (error) {
    return { problem: 'OpenBorg on port ' + port + ' did not answer: ' + error.message }
  }
}

// Stops the OpenBorg published on this port with Docker Compose. Its runtime manager stops the agents' computers on
// the way, and all data stays. Resolves to a sentence when it could not.
async function stopOpenBorg(port, run = docker) {
  try {
    const ids = (await run(['ps', '-q', '--filter', 'label=com.docker.compose.service=api'])).split(/\s+/).filter(Boolean)
    const project = ids.length ? localProject(JSON.parse(await run(['inspect', ...ids])), port) : undefined
    if (!project) return 'Docker has no running OpenBorg on port ' + port + '.'
    await run(['compose', '-p', project, 'stop'], 120_000)
    return undefined
  } catch (error) {
    return error.message
  }
}

// Does what the owner chose for each OpenBorg on this computer. The password of the app's own comes from the app,
// that of another from its .env file. Resolves to what the owner should hear afterwards, if anything.
async function onQuit(choice, ports, { ownPort, ownPassword, password = localPassword, stopAll = stopComputers, stop = stopOpenBorg } = {}) {
  const notes = []
  await Promise.all(ports.map(async port => {
    if (choice === 'openborg') {
      const problem = await stop(port)
      if (problem) notes.push(problem)
      return
    }
    const secret = port === ownPort ? ownPassword : (await password(port))?.password
    if (!secret) return notes.push('The app found no owner password for OpenBorg on port ' + port + ', so its computers keep running.')
    const { busy, problem } = await stopAll(port, secret)
    if (problem) notes.push(problem)
    if (busy?.length) notes.push('Still running a task or under your control: ' + busy.join(', ') + '.')
  }))
  return notes
}

module.exports = { localPorts, onQuit, quitChoice, quitChoices, quitLabels, runningPorts, stopComputers, stopOpenBorg }
