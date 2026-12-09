import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { logChanged, logCleared, openSystemLog, readSystemLog, sparing } from '../apps/control/system-log.ts'

function logFolder(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'openborg-log-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  return folder
}
// A clock the test moves, and the lines the service printed.
function service(folder: string, name: string, options: { days?: number; maxBytes?: number; env?: NodeJS.ProcessEnv } = {}) {
  const clock = { now: new Date('2026-03-10T08:00:00.000Z') }
  const printed: string[] = []
  const log = openSystemLog({ folder, service: name, env: {}, ...options, now: () => clock.now, echo: line => printed.push(line) })
  return { log, clock, printed }
}
const lines = (folder: string, file: string) => readFileSync(join(folder, file), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))

test('each entry is one JSON line in the service’s file for the day, and the same line is printed', t => {
  const folder = logFolder(t)
  const { log, printed } = service(folder, 'api')
  log('info', 'service.started', { version: '1.2.3' })
  log('warn', 'api.request', { method: 'POST', route: '/api/agents/:id/computer', status: 409, agent: undefined, note: '' })
  assert.deepEqual(readdirSync(folder), ['api-2026-03-10.log'])
  assert.deepEqual(lines(folder, 'api-2026-03-10.log'), [
    { time: '2026-03-10T08:00:00.000Z', service: 'api', level: 'info', event: 'service.started', version: '1.2.3' },
    { time: '2026-03-10T08:00:00.000Z', service: 'api', level: 'warn', event: 'api.request', method: 'POST', route: '/api/agents/:id/computer', status: 409 },
  ])
  assert.deepEqual(printed, readFileSync(join(folder, 'api-2026-03-10.log'), 'utf8').trimEnd().split('\n'))
})

test('an entry never carries a configured secret, a credential with a known shape, or a second line', t => {
  const folder = logFolder(t)
  const { log, printed } = service(folder, 'api', { env: {
    OPENBORG_PASSWORD: 'correct horse battery', RUNTIME_TOKEN: 'r'.repeat(40), ANTHROPIC_API_KEY: 'key-from-the-environment',
    DATABASE_URL: 'postgres://openborg:database-pass-9@db:5432/openborg', OPENBORG_ORIGIN: 'https://borg.example', SHORT_KEY: 'abc',
  } })
  log('error', 'request.failed', { message: [
    'password correct horse battery', 'token ' + 'r'.repeat(40), 'key-from-the-environment',
    'connect postgres://openborg:database-pass-9@db:5432/openborg', 'only the password database-pass-9',
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz', 'xoxb-1234567890-abcdefghij',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'https://user:hunter2hunter2@proxy.example/path', 'https://borg.example stays', 'abc stays',
  ].join('\n'), event: 'spoofed', time: 'spoofed' })
  const text = printed.join('\n') + readFileSync(join(folder, 'api-2026-03-10.log'), 'utf8')
  for (const secret of ['correct horse battery', 'r'.repeat(40), 'key-from-the-environment', 'database-pass-9', 'abcdefghijklmnopqrstuvwxyz012345',
    'sk-ant-api03', 'xoxb-1234567890', 'ghp_abcdefghij', 'hunter2hunter2']) {
    assert.ok(!text.includes(secret), secret)
  }
  const [entry] = lines(folder, 'api-2026-03-10.log')
  assert.match(entry.message, /^password \[secret\] token \[secret\] \[secret\] connect \[secret\] only the password \[secret\] Authorization: Bearer \[secret\] /)
  assert.match(entry.message, /https:\/\/user:\[secret\]@proxy\.example\/path https:\/\/borg\.example stays abc stays$/)
  assert.equal(entry.event, 'request.failed', 'A detail cannot replace what the entry is')
  assert.equal(entry.time, '2026-03-10T08:00:00.000Z')

  log('error', 'request.failed', { message: 'x'.repeat(5000) })
  assert.equal(lines(folder, 'api-2026-03-10.log')[1].message.length, 600)
})

test('a new day starts a new file, and files older than the days kept are removed for that service only', t => {
  const folder = logFolder(t)
  const api = service(folder, 'api', { days: 3 })
  const runtime = service(folder, 'runtime', { days: 3 })
  writeFileSync(join(folder, 'notes.txt'), 'not a log')
  for (const day of ['05', '06', '07', '08', '09', '10']) {
    api.clock.now = runtime.clock.now = new Date(`2026-03-${day}T23:59:59.999Z`)
    api.log('info', 'day', { day })
    if (day === '05') runtime.log('info', 'day', { day })
  }
  assert.deepEqual(readdirSync(folder).sort(), ['api-2026-03-08.log', 'api-2026-03-09.log', 'api-2026-03-10.log', 'notes.txt', 'runtime-2026-03-05.log'],
    'Each service removes its own old files when it next writes')
  api.clock.now = new Date('2026-03-11T00:00:00.000Z')
  api.log('info', 'day', { day: '11' })
  assert.deepEqual(lines(folder, 'api-2026-03-11.log').map(entry => entry.day), ['11'])
  assert.ok(!readdirSync(folder).includes('api-2026-03-08.log'))
})

test('failures that anyone can cause are written a few times a minute for each name', () => {
  const start = Date.parse('2026-03-10T08:00:00.000Z')
  assert.deepEqual(Array.from({ length: 8 }, (_, n) => sparing('test-key-a', start + n * 1000)), [true, true, true, true, true, 'last', false, false])
  assert.equal(sparing('test-key-b', start + 9000), true, 'Another name has its own count')
  assert.equal(sparing('test-key-a', start + 60_000), true, 'The next minute starts again')
})

test('a day’s file has a size limit, and its last quarter takes only sign-ins, requests and service entries', t => {
  const folder = logFolder(t)
  const file = 'api-2026-03-10.log'
  const first = service(folder, 'api', { maxBytes: 2000 })
  // A fault that repeats, or anything else that is not part of the audit trail, stops at three quarters.
  for (let n = 0; n < 60; n++) first.log('error', 'request.failed', { n })
  const noisy = lines(folder, file)
  assert.ok(noisy.length > 5 && noisy.length < 25, String(noisy.length))
  assert.equal(noisy.at(-1).event, 'log.limited')
  assert.equal(noisy.filter(entry => entry.event === 'log.limited').length, 1, 'It says so once')
  assert.equal(first.printed.length, 60, 'The container output still has every line')

  first.log('info', 'owner.signed-in', { method: 'password' })
  first.log('error', 'request.failed', { n: 'after' })
  first.log('warn', 'mcp.failed', { key: 'key-a' })
  first.log('info', 'mcp.request', { key: 'key-a', permission: 'rename' })
  assert.deepEqual(lines(folder, file).slice(noisy.length).map(entry => entry.event), ['owner.signed-in', 'mcp.request'],
    'The audit trail still has room, and failed requests of a key do not take it')
  for (let n = 0; n < 60; n++) first.log('warn', 'api.request', { method: 'POST', route: '/api/agents', status: 201 })
  const full = lines(folder, file)
  assert.equal(full.at(-1).event, 'log.full')
  assert.equal(full.filter(entry => entry.event === 'log.full').length, 1)
  assert.ok(readFileSync(join(folder, file)).length < 2400, 'The limit holds, give or take the closing note')

  const restarted = service(folder, 'api', { maxBytes: 2000 })
  restarted.log('info', 'service.started')
  assert.equal(lines(folder, file).length, full.length, 'A restart does not reopen a full day')
  restarted.clock.now = new Date('2026-03-11T00:00:01.000Z')
  restarted.log('error', 'request.failed', { n: 'next day' })
  assert.equal(lines(folder, 'api-2026-03-11.log').length, 1, 'The next day starts empty')
})

test('a log that cannot be written never stops the service', { skip: process.getuid?.() === 0 && 'root can write anywhere' }, t => {
  const folder = logFolder(t)
  chmodSync(folder, 0o500)
  try {
    const { log, printed } = service(join(folder, 'missing'), 'api')
    assert.doesNotThrow(() => log('info', 'service.started'))
    assert.equal(printed.length, 1)
    assert.deepEqual(readSystemLog(join(folder, 'missing')), { entries: [], more: false })
  } finally {
    chmodSync(folder, 0o700)
  }
})

test('the log reads newest first across services, and can be searched and narrowed', t => {
  const folder = logFolder(t)
  const api = service(folder, 'api')
  const runtime = service(folder, 'runtime')
  const at = (time: string) => { api.clock.now = runtime.clock.now = new Date(time) }
  at('2026-03-09T10:00:00.000Z'); api.log('info', 'owner.signed-in', { method: 'password' })
  at('2026-03-10T08:00:00.000Z'); runtime.log('info', 'computer.start', { agent: 'agent-a', status: 'starting' })
  at('2026-03-10T08:00:50.000Z'); runtime.log('warn', 'computer.restarting', { agent: 'agent-a', exitCode: 1, restarts: 3 })
  at('2026-03-10T08:01:00.000Z'); api.log('error', 'request.failed', { route: '/api/agents/:id/computer', message: 'No Space left on device' })
  at('2026-03-10T08:02:00.000Z'); runtime.log('info', 'computer.start', { agent: 'agent-b', status: 'running' })
  writeFileSync(join(folder, 'api-2026-03-10.log'), readFileSync(join(folder, 'api-2026-03-10.log'), 'utf8') + 'not json\n{"event":"no time"}\n\n')
  writeFileSync(join(folder, 'notes.txt'), '{"time":"2026-03-10T09:00:00.000Z","event":"not a log file"}\n')

  const all = readSystemLog(folder)
  assert.deepEqual(all.entries.map(entry => entry.event), ['computer.start', 'request.failed', 'computer.restarting', 'computer.start', 'owner.signed-in'])
  assert.equal(all.more, false)
  assert.deepEqual(readSystemLog(folder, { problems: true }).entries.map(entry => entry.level), ['error', 'warn'])
  assert.deepEqual(readSystemLog(folder, { query: ' no space LEFT ' }).entries.map(entry => entry.event), ['request.failed'])
  assert.deepEqual(readSystemLog(folder, { query: 'computer.start' }).entries.map(entry => entry.agent), ['agent-b', 'agent-a'])
  assert.deepEqual(readSystemLog(folder, { agent: 'agent-a' }).entries.map(entry => entry.event), ['computer.restarting', 'computer.start'])
  assert.deepEqual(readSystemLog(folder, { agent: 'agent-a', problems: true, query: 'restarts' }).entries.length, 1)
  assert.deepEqual(readSystemLog(folder, { query: 'nothing says this' }), { entries: [], more: false })
})

test('older entries follow from the last one shown, with none lost or repeated', t => {
  const folder = logFolder(t)
  const api = service(folder, 'api')
  const dispatcher = service(folder, 'dispatcher')
  let n = 0
  // Three days, with several entries of two services in the same millisecond, which is where a page could lose one.
  for (const day of ['08', '09', '10']) {
    for (const second of ['01', '01', '02', '03', '03', '03', '04']) {
      api.clock.now = dispatcher.clock.now = new Date(`2026-03-${day}T12:00:${second}.000Z`)
      api.log('info', 'entry', { n: n++ })
      dispatcher.log('info', 'entry', { n: n++ })
    }
  }
  const seen: number[] = []
  let before = ''
  for (let pages = 0; pages < 30; pages++) {
    const page = readSystemLog(folder, { before, limit: 5 })
    seen.push(...page.entries.map(entry => entry.n as number))
    assert.ok(page.entries.every((entry, index) => !index || entry.time <= page.entries[index - 1].time), 'newest first')
    if (!page.more) break
    before = page.entries.at(-1)!.time
  }
  assert.equal(seen.length, n)
  assert.deepEqual([...new Set(seen)].sort((a, b) => a - b), Array.from({ length: n }, (_, index) => index))
})

test('a condition that lasts is reported when it starts or changes, and again only after it ended', () => {
  const key = 'test:' + Math.random()
  assert.deepEqual([logChanged(key, 'exit 1'), logChanged(key, 'exit 1'), logChanged(key, 'exit 2'), logChanged(key, 'exit 2')], [true, false, true, false])
  assert.equal(logCleared(key), true)
  assert.equal(logCleared(key), false, 'Nothing to report as over twice')
  assert.equal(logChanged(key, 'exit 2'), true)
  logCleared(key)
})
