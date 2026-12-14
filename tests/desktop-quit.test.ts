import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const { localPorts, onQuit, quitChoice, quitLabels, runningPorts, stopComputers, stopOpenBorg } = require('../apps/desktop/quit.cjs')

test('quitting asks until the owner remembers a choice, and a file that cannot be read asks again', () => {
  const files = new Map<string, string>()
  const store = quitChoice('/profile/quit.json', { read: (path: string) => files.get(path) ?? '', write: (path: string, text: string) => files.set(path, text) })
  assert.equal(store.get(), 'ask')
  store.set('computers')
  assert.equal(store.get(), 'computers')
  assert.deepEqual(JSON.parse(files.get('/profile/quit.json')!), { onQuit: 'computers' })
  assert.throws(() => store.set('everything'), /Unknown choice/)
  files.set('/profile/quit.json', '{"onQuit":"everything"}')
  assert.equal(store.get(), 'ask')
  files.set('/profile/quit.json', 'not json')
  assert.equal(store.get(), 'ask')
  assert.deepEqual(quitLabels, { ask: 'Ask', computers: 'Stop agents’ computers', openborg: 'Stop OpenBorg', nothing: 'Keep running' })
})

test('only OpenBorgs on this computer are asked about, each once', () => {
  assert.deepEqual(localPorts({}), [])
  assert.deepEqual(localPorts({ own: { port: 4090 }, installation: { port: '4080' }, workspace: new URL('http://localhost:4080') }), ['4090', '4080'])
  assert.deepEqual(localPorts({ workspace: new URL('http://127.0.0.1') }), ['80'])
  assert.deepEqual(localPorts({ workspace: new URL('https://borg.example.com') }), [], 'A server elsewhere is never touched')
})

test('an OpenBorg that does not answer is not asked about', async () => {
  const request = async (url: string) => {
    if (url.includes(':4080/')) return new Response('{}', { status: 200 })
    if (url.includes(':4090/')) return new Response('', { status: 503 })
    throw new TypeError('fetch failed')
  }
  assert.deepEqual(await runningPorts(['4080', '4090', '4091'], request), ['4080'])
})

// An OpenBorg API that knows two running computers, one of which a task holds.
function api(answers: { login?: number } = {}) {
  const calls: { path: string; method: string; cookie?: string | null; origin?: string | null; body?: unknown }[] = []
  const request = async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    const { pathname } = new URL(url)
    calls.push({ path: pathname, method: init.method ?? 'GET', cookie: headers.get('cookie'), origin: headers.get('origin'), body: init.body && JSON.parse(String(init.body)) })
    if (pathname === '/api/login') return new Response('{}', { status: answers.login ?? 200, headers: { 'set-cookie': 'openborg_session=abc; HttpOnly' } })
    if (pathname === '/api/usage') return Response.json({ agents: [{ id: 'a1', name: 'Idle' }, { id: 'a2', name: 'Busy' }] })
    if (pathname === '/api/agents/a2/computer') return Response.json({ error: 'Release control or cancel the active run first' }, { status: 409 })
    return Response.json({ status: 'stopped' })
  }
  return { calls, request }
}

test('stopping computers signs in, stops each running one as the owner would, and leaves one a task holds', async () => {
  const { calls, request } = api()
  assert.deepEqual(await stopComputers('4080', 'secret', request), { busy: ['Busy'] })
  assert.deepEqual(calls.map(call => call.method + ' ' + call.path),
    ['POST /api/login', 'GET /api/usage', 'POST /api/agents/a1/computer', 'POST /api/agents/a2/computer', 'POST /api/logout'])
  assert.deepEqual(calls[0].body, { password: 'secret' })
  assert.deepEqual(calls[2].body, { action: 'stop' })
  assert.ok(calls.slice(1).every(call => call.cookie === 'openborg_session=abc'))
  assert.ok(calls.every(call => call.origin === 'http://localhost:4080'))

  const refused = api({ login: 401 })
  assert.match((await stopComputers('4080', 'wrong', refused.request)).problem, /did not accept the app’s sign-in/)
  assert.equal(refused.calls.length, 1)
})

test('stopping OpenBorg stops the Compose project published on the port, and only that one', async () => {
  const ran: string[][] = []
  const containers = [
    { Config: { Labels: { 'com.docker.compose.project': 'other' } }, HostConfig: { PortBindings: { '4080/tcp': [{ HostPort: '4081' }] } } },
    { Config: { Labels: { 'com.docker.compose.project': 'openborg' } }, HostConfig: { PortBindings: { '4080/tcp': [{ HostPort: '4080' }] } } },
  ]
  const run = async (args: string[]) => {
    ran.push(args)
    return args[0] === 'ps' ? 'one\ntwo\n' : args[0] === 'inspect' ? JSON.stringify(containers) : ''
  }
  assert.equal(await stopOpenBorg('4080', run), undefined)
  assert.deepEqual(ran.at(-1), ['compose', '-p', 'openborg', 'stop'])
  assert.match(await stopOpenBorg('4099', run), /no running OpenBorg on port 4099/)
})

test('the choice is carried out for each OpenBorg, with the app’s own password for its own', async () => {
  const asked: string[] = []
  const stopAll = async (port: string, password: string) => {
    asked.push(port + ':' + password)
    return port === '4080' ? { busy: ['Busy'] } : { busy: [] }
  }
  const password = async (port: string) => port === '4080' ? { password: 'from-env' } : undefined
  const notes = await onQuit('computers', ['4090', '4080', '4070'], { ownPort: '4090', ownPassword: 'own', password, stopAll })
  assert.deepEqual(asked.sort(), ['4080:from-env', '4090:own'])
  assert.deepEqual(notes.sort(), [
    'Still running a task or under your control: Busy.',
    'The app found no owner password for OpenBorg on port 4070, so its computers keep running.',
  ])
  const stopped: string[] = []
  assert.deepEqual(await onQuit('openborg', ['4090'], { stop: async (port: string) => { stopped.push(port) } }), [])
  assert.deepEqual(stopped, ['4090'])
})
