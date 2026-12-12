'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { win32 } = require('node:path')
const { EventEmitter } = require('node:events')
const { choices, contextOf, fromContext, installed, launch, remembered, run, signInStart, start, startAndWait, startAtSignIn, startCommand } = require('./docker-runtime.cjs')

// A computer with these files, and commands that answer from `answers` by their command line.
function computer(platform, files = {}, answers = {}) {
  const written = {}
  const ran = []
  const system = {
    platform, home: '/home/owner', env: { PATH: '' }, written, ran,
    exists: path => path in files || path in written,
    read: path => {
      if (path in written) return written[path]
      if (typeof files[path] === 'string') return files[path]
      throw new Error('missing')
    },
    write: (path, text) => { written[path] = text },
    run: async (command, args, options) => {
      ran.push({ line: [command, ...args].join(' '), options })
      const answer = answers[[command, ...args].join(' ')]
      if (answer instanceof Error) throw answer
      return answer ?? ''
    },
    spawn: async (command, args) => { ran.push({ line: [command, ...args].join(' ') }) },
  }
  return system
}

const colima = { kind: 'colima', name: 'Colima', command: '/opt/homebrew/bin/colima', profile: 'default' }
const desktop = { kind: 'docker-desktop', name: 'Docker Desktop', app: '/Applications/Docker.app' }

test('desktop finds each kind of Docker installed on this computer', () => {
  const mac = computer('darwin', { '/Applications/Docker.app': 1, '/home/owner/Applications/OrbStack.app': 1, '/opt/homebrew/bin/colima': 1 })
  assert.deepEqual(installed(mac).map(docker => docker.kind), ['docker-desktop', 'orbstack', 'colima'])
  assert.equal(installed(mac)[2].command, '/opt/homebrew/bin/colima')
  const linux = computer('linux', { '/opt/docker-desktop': 1, '/usr/bin/dockerd': 1 })
  assert.deepEqual(installed(linux).map(docker => docker.kind), ['docker-desktop', 'engine'])
  const windows = computer('win32', { [win32.join('C:\\Program Files', 'Docker', 'Docker', 'Docker Desktop.exe')]: 1 })
  assert.deepEqual(installed(windows).map(docker => docker.kind), ['docker-desktop'])
  assert.deepEqual(installed(computer('darwin')), [])
})

test('desktop knows which Docker the current context uses, and the context of each', () => {
  const found = [desktop, colima, { kind: 'engine', name: 'Docker Engine' }]
  assert.equal(fromContext('colima', found, 'darwin').kind, 'colima')
  assert.equal(fromContext('colima-work', found, 'darwin').profile, 'work')
  assert.equal(contextOf(fromContext('colima-work', found, 'darwin')), 'colima-work')
  assert.equal(fromContext('desktop-linux', found, 'darwin').kind, 'docker-desktop')
  assert.equal(fromContext('default', found, 'linux').kind, 'engine')
  assert.equal(fromContext('default', found, 'darwin').kind, 'docker-desktop')
  assert.equal(fromContext('orbstack', found, 'darwin'), undefined)
  assert.equal(fromContext('remote-server', found, 'darwin'), undefined)
  assert.equal(contextOf(colima), 'colima')
  assert.equal(contextOf(desktop), 'desktop-linux')
})

test('desktop starts the chosen Docker, and Colima with the commands it needs on its PATH', async () => {
  const mac = computer('darwin')
  await start(colima, mac)
  assert.equal(mac.ran[0].line, '/opt/homebrew/bin/colima start')
  assert.match(mac.ran[0].options.env.PATH, /^\/opt\/homebrew\/bin:/)
  await start({ ...colima, profile: 'work' }, mac)
  assert.equal(mac.ran[1].line, '/opt/homebrew/bin/colima start --profile work')
  await start(desktop, mac)
  assert.equal(mac.ran[2].line, '/usr/bin/open -g -a /Applications/Docker.app')
  assert.deepEqual(startCommand({ kind: 'engine' }, 'linux'), ['pkexec', 'systemctl', 'start', 'docker.service'])
  const windows = computer('win32')
  await start({ kind: 'docker-desktop', app: 'C:\\Docker Desktop.exe' }, windows)
  assert.equal(windows.ran[0].line, 'C:\\Docker Desktop.exe')
})

test('desktop reads whether Docker Desktop starts at sign-in, and an explicit no is off', async () => {
  const store = '/home/owner/Library/Group Containers/group.com.docker/settings-store.json'
  const legacy = '/home/owner/Library/Group Containers/group.com.docker/settings.json'
  assert.equal(await signInStart(desktop, computer('darwin', { [store]: '{"AutoStart":true}' })), 'on')
  assert.equal(await signInStart(desktop, computer('darwin', { [store]: '{"AutoStart":false}' })), 'off')
  assert.equal(await signInStart(desktop, computer('darwin', { [legacy]: '{"autoStart":false}' })), 'off')
  assert.equal(await signInStart(desktop, computer('darwin', { [store]: '{"OpenUIOnStartupDisabled":true}' })), 'unset')
  assert.equal(await signInStart(desktop, computer('darwin', { [store]: 'not json' })), 'unset')
  assert.equal(await signInStart(desktop, computer('linux', {}, { 'systemctl --user is-enabled docker-desktop': 'enabled\n' })), 'on')
})

test('desktop reads whether Colima, OrbStack and Docker Engine start at sign-in', async () => {
  assert.equal(await signInStart(colima, computer('darwin')), 'unset')
  assert.equal(await signInStart(colima, computer('darwin', { '/home/owner/Library/LaunchAgents/homebrew.mxcl.colima.plist': 1 })), 'on')
  assert.equal(await signInStart(colima, computer('linux', { '/home/owner/.config/systemd/user/homebrew.colima.service': 1 })), 'on')
  const orbstack = { kind: 'orbstack', name: 'OrbStack', app: '/Applications/OrbStack.app' }
  const orbctl = '/home/owner/.orbstack/bin/orbctl'
  assert.equal(await signInStart(orbstack, computer('darwin', { [orbctl]: 1 }, { [orbctl + ' config show']: 'app.start_at_login: false\n' })), 'off')
  assert.equal(await signInStart(orbstack, computer('darwin', { [orbctl]: 1 }, { [orbctl + ' config show']: 'app.start_at_login: true\n' })), 'on')
  assert.equal(await signInStart(orbstack, computer('darwin')), 'unset')
  const engine = { kind: 'engine', name: 'Docker Engine' }
  const linux = (service, socket) => computer('linux', {}, { 'systemctl is-enabled docker.service': service, 'systemctl is-enabled docker.socket': socket })
  assert.equal(await signInStart(engine, linux('enabled', 'disabled')), 'on')
  assert.equal(await signInStart(engine, linux('disabled', 'enabled')), 'on')
  assert.equal(await signInStart(engine, linux('masked', 'disabled')), 'off')
  assert.equal(await signInStart(engine, linux(new Error('disabled'), new Error('disabled'))), 'unset')
})

test('desktop adds a login item that starts the chosen Docker, and then reads it as on', async () => {
  const mac = computer('darwin')
  await startAtSignIn(colima, mac)
  const agent = mac.written['/home/owner/Library/LaunchAgents/org.openborg.docker.colima.plist']
  assert.match(agent, /<string>\/opt\/homebrew\/bin\/colima<\/string>\s*<string>start<\/string>/)
  assert.match(agent, /<key>RunAtLoad<\/key>\s*<true\/>/)
  assert.doesNotMatch(agent, /KeepAlive/)
  assert.equal(await signInStart(colima, mac), 'on')
  // A yes for Colima is not a yes for another Docker: that one is still asked about.
  assert.equal(await signInStart(desktop, mac), 'unset')
  // The login item is the owner's yes, even where Docker Desktop's own setting says no.
  await startAtSignIn(desktop, mac)
  mac.written['/home/owner/Library/Group Containers/group.com.docker/settings-store.json'] = '{"AutoStart":false}'
  assert.equal(await signInStart(desktop, mac), 'on')
  assert.match(mac.written['/home/owner/Library/LaunchAgents/org.openborg.docker.docker-desktop.plist'], /<string>org\.openborg\.docker\.docker-desktop<\/string>/)

  const linux = computer('linux')
  await startAtSignIn({ ...colima, command: '/home/owner/.local/bin/colima' }, linux)
  assert.match(linux.written['/home/owner/.config/autostart/org.openborg.docker.colima.desktop'], /^Exec="\/home\/owner\/.local\/bin\/colima" "start"$/m)
  await startAtSignIn({ kind: 'docker-desktop' }, linux)
  await startAtSignIn({ kind: 'engine' }, linux)
  assert.deepEqual(linux.ran.map(call => call.line), ['systemctl --user enable docker-desktop', 'pkexec systemctl enable docker.service'])

  const windows = computer('win32')
  await startAtSignIn({ kind: 'docker-desktop', app: 'C:\\Docker\\Docker Desktop.exe' }, windows)
  assert.equal(windows.ran[0].line, 'reg add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v org.openborg.docker.docker-desktop /t REG_SZ /d "C:\\Docker\\Docker Desktop.exe" /f')
})

test('desktop remembers the Docker to start and the Docker not to ask about again', () => {
  const system = computer('darwin', { '/data/docker.json': '{"runtime":"colima","declined":["orbstack","junk"]}' })
  const saved = choices('/data/docker.json', system)
  assert.equal(saved.runtime, 'colima')
  assert.deepEqual(saved.declined, ['orbstack'])
  saved.save({ declined: [...saved.declined, 'colima'] })
  assert.deepEqual(saved.declined, ['orbstack', 'colima'])
  assert.deepEqual(JSON.parse(system.written['/data/docker.json']), { runtime: 'colima', declined: ['orbstack', 'colima'] })
  assert.deepEqual(choices('/data/docker.json', system).declined, ['orbstack', 'colima'])
  const empty = choices('/data/missing.json', computer('darwin'))
  assert.equal(empty.runtime, undefined)
  assert.deepEqual(empty.declined, [])
})

test('desktop reaches a Docker through the context it creates while it starts', async () => {
  // The owner's context is default. Colima creates its own context during its first start, and only that one answers.
  const contexts = ['default']
  let using
  const problem = await startAndWait(colima, {
    start: async () => { contexts.push('colima') },
    contexts: async () => ({ current: using ?? 'default', all: [...contexts] }),
    use: name => { using = name },
    state: async () => using === 'colima' ? 'running' : 'stopped',
    forget: () => assert.fail('a Docker that answers is remembered'),
    sleep: async () => {},
  })
  assert.equal(problem, undefined)
  assert.equal(using, 'colima')

  // Docker Desktop creates its context a little after its app opens: the app keeps looking for it while it waits.
  let checks = 0
  using = undefined
  assert.equal(await startAndWait(desktop, {
    start: async () => {},
    contexts: async () => ({ current: 'default', all: ++checks > 2 ? ['default', 'desktop-linux'] : ['default'] }),
    use: name => { using = name },
    state: async () => using === 'desktop-linux' ? 'running' : 'stopped',
    forget: () => assert.fail('a Docker that answers is remembered'),
    sleep: async () => {},
  }), undefined)
  assert.equal(using, 'desktop-linux')
})

test('desktop forgets the Docker it always starts when it does not start or never answers, and asks again', async () => {
  const orbstack = { kind: 'orbstack', name: 'OrbStack', app: '/Applications/OrbStack.app' }
  const found = [orbstack, colima]
  const system = computer('darwin')
  const saved = choices('/data/docker.json', system)
  const attempt = overrides => {
    let clock = 0
    return startAndWait(colima, {
      start: async () => {}, contexts: async () => ({ current: 'default', all: ['default', 'colima'] }), use: () => {},
      state: async () => 'stopped', forget: () => saved.save({ runtime: undefined }),
      wait: 180_000, now: () => clock, sleep: async ms => { clock += ms }, ...overrides,
    })
  }

  // The owner said always start Colima: the next attempt starts it without asking.
  saved.save({ runtime: 'colima' })
  assert.equal(remembered(found, saved.runtime), colima)
  // Colima starts, but its engine never answers within three minutes.
  assert.equal(await attempt(), 'Colima started, but Docker is not answering yet. Try again in a moment.')
  assert.equal(saved.runtime, undefined)
  assert.equal(JSON.parse(system.written['/data/docker.json']).runtime, undefined)
  // With two installed and none remembered, the next attempt shows the chooser.
  assert.equal(remembered(found, choices('/data/docker.json', system).runtime), undefined)

  saved.save({ runtime: 'colima' })
  assert.equal(await attempt({ start: async () => { throw new Error('lima is missing') } }), 'Colima did not start. lima is missing')
  assert.equal(saved.runtime, undefined)
  // The only Docker installed needs no choice.
  assert.equal(remembered([colima], undefined), colima)
})

test('desktop reads a masked Docker Engine as off through the command wrapper, which systemctl answers with a failure', async () => {
  // systemctl is-enabled prints the state on stdout and exits nonzero for a disabled or masked unit.
  const states = { 'docker.service': ['masked', 1], 'docker.socket': ['disabled', 1] }
  const linux = { ...computer('linux'), run: (command, args, options) => {
    assert.equal(command, 'systemctl')
    const [state, status] = states[args[1]]
    return run(process.execPath, ['-e', `process.stdout.write(${JSON.stringify(state + '\n')}); process.exit(${status})`], options)
  } }
  const engine = { kind: 'engine', name: 'Docker Engine' }
  assert.equal(await signInStart(engine, linux), 'off')
  states['docker.service'] = ['disabled', 1]
  assert.equal(await signInStart(engine, linux), 'unset')
  states['docker.socket'] = ['enabled', 0]
  assert.equal(await signInStart(engine, linux), 'on')
  await assert.rejects(run(process.execPath, ['-e', 'process.stdout.write("masked"); process.exit(1)']), error => error.stdout === 'masked')
})

test('desktop reports a Docker Desktop on Windows that cannot be launched instead of crashing', async () => {
  await assert.rejects(launch(process.execPath + '-missing', []), { code: 'ENOENT' })
  const windows = { ...computer('win32'), spawn: (program, args) => launch(program, args) }
  await assert.rejects(start({ kind: 'docker-desktop', app: 'C:\\missing\\Docker Desktop.exe' }, windows))

  // A program that runs is detached once it has started.
  const child = new EventEmitter()
  let unref = false
  child.unref = () => { unref = true }
  const started = launch('Docker Desktop.exe', [], () => { setImmediate(() => child.emit('spawn')); return child })
  await started
  assert.equal(unref, true)
})
