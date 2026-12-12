'use strict'

// The Docker that runs a local OpenBorg: which kinds are installed on this computer, which one Docker's current context
// uses, how to start one, and whether it starts when the owner signs in to the computer. Everything that touches the
// system comes in through `system`, so that the tests can describe a computer.

const { execFile, spawn } = require('node:child_process')
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { dirname, posix, win32 } = require('node:path')
const { dockerSaid, findCommand } = require('./local.cjs')
const { autostartEntry, autostartFile } = require('./login.cjs')

// Paths as the computer described writes them, which the tests describe for every platform on any of them.
const paths = system => system.platform === 'win32' ? win32 : posix

const names = { 'docker-desktop': 'Docker Desktop', colima: 'Colima', orbstack: 'OrbStack', engine: 'Docker Engine' }
// The login item this app adds, where the Docker kind has no setting of its own the app can turn on. Its name says
// which kind it starts, so that a yes for one Docker never reads as a yes for another.
const label = runtime => 'org.openborg.docker.' + runtime.kind

function run(command, args, { timeout = 20_000, env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, windowsHide: true, maxBuffer: 8 << 20, env: env && { ...process.env, ...env } }, (error, stdout, stderr) => {
      if (!error) return resolve(String(stdout))
      // Some commands answer on stdout and say so with their exit status too, as `systemctl is-enabled` does for a
      // disabled or masked service, so the failure keeps what the command printed.
      reject(Object.assign(new Error(dockerSaid(stderr) || error.message), { stdout: String(stdout) }))
    })
  })
}

const localSystem = () => ({
  platform: process.platform, home: homedir(), env: process.env, exists: existsSync, run,
  read: file => readFileSync(file, 'utf8'),
  write: (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) },
  spawn: launch,
})

// Starts a program that keeps running on its own. Resolves once it runs, and rejects when it cannot be started.
function launch(program, args, spawnChild = spawn) {
  return new Promise((resolve, reject) => {
    const child = spawnChild(program, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

// A command in the folders where the app looks for Docker's own.
const command = (system, name) => findCommand(name, { env: system.env, platform: system.platform, home: system.home, exists: system.exists })

function application(system, name) {
  return [paths(system).join('/Applications', name), paths(system).join(system.home, 'Applications', name)].find(path => system.exists(path))
}

const desktopExe = system => paths(system).join(system.env.ProgramFiles || 'C:\\Program Files', 'Docker', 'Docker', 'Docker Desktop.exe')

// The kinds of Docker installed here, each with what starting it needs.
function installed(system = localSystem()) {
  const found = []
  if (system.platform === 'darwin') {
    const desktop = application(system, 'Docker.app')
    if (desktop) found.push({ kind: 'docker-desktop', app: desktop })
    const orbstack = application(system, 'OrbStack.app')
    if (orbstack) found.push({ kind: 'orbstack', app: orbstack })
  }
  if (system.platform === 'linux' && system.exists('/opt/docker-desktop')) found.push({ kind: 'docker-desktop' })
  if (system.platform === 'win32' && system.exists(desktopExe(system))) found.push({ kind: 'docker-desktop', app: desktopExe(system) })
  const colima = system.platform !== 'win32' && command(system, 'colima')
  if (colima) found.push({ kind: 'colima', command: colima, profile: 'default' })
  if (system.platform === 'linux' && ['/usr/bin/dockerd', '/usr/sbin/dockerd', '/usr/local/bin/dockerd'].some(path => system.exists(path))) {
    found.push({ kind: 'engine' })
  }
  return found.map(runtime => ({ ...runtime, name: names[runtime.kind] }))
}

// The installed kind that a Docker context belongs to.
function fromContext(context, found, platform) {
  const colima = /^colima(?:-([a-z0-9._-]+))?$/i.exec(context ?? '')
  const of = kind => found.find(runtime => runtime.kind === kind)
  if (colima) return of('colima') && { ...of('colima'), profile: colima[1] || 'default' }
  if (context === 'desktop-linux') return of('docker-desktop')
  if (context === 'orbstack') return of('orbstack')
  if (context === 'default') return platform === 'linux' ? of('engine') ?? of('docker-desktop') : of('docker-desktop') ?? of('orbstack')
  return undefined
}

// The Docker context that reaches a kind once it runs.
function contextOf(runtime) {
  if (runtime.kind === 'colima') return runtime.profile === 'default' ? 'colima' : 'colima-' + runtime.profile
  return { 'docker-desktop': 'desktop-linux', orbstack: 'orbstack', engine: 'default' }[runtime.kind]
}

// The Docker to start without asking: the one the owner said to always start, or the only one installed.
function remembered(found, runtime) {
  return found.find(docker => docker.kind === runtime) ?? (found.length === 1 ? found[0] : undefined)
}

// Starts a Docker and waits up to `wait` for it to answer, through the context that reaches it. Some Dockers create
// that context only when they first start, so it is looked for after starting and while waiting. Resolves to nothing
// once Docker answers, or to a sentence saying why not. `forget` drops a remembered choice that did not start or
// answer, so that the next attempt asks again.
async function startAndWait(runtime, { start, contexts, use, state, forget, wait = 180_000, every = 2_000, now = Date.now, sleep = delay }) {
  try {
    await start(runtime)
  } catch (error) {
    forget()
    return runtime.name + ' did not start. ' + error.message
  }
  const name = contextOf(runtime)
  let reached = false
  const deadline = now() + wait
  for (;;) {
    if (!reached && (await contexts())?.all.includes(name)) {
      use(name)
      reached = true
    }
    if (await state() === 'running') return undefined
    if (now() >= deadline) break
    await sleep(every)
  }
  forget()
  return runtime.name + ' started, but Docker is not answering yet. Try again in a moment.'
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

// The command that starts a kind, for now and for a login item.
function startCommand(runtime, platform) {
  if (runtime.kind === 'colima') return [runtime.command, 'start', ...(runtime.profile === 'default' ? [] : ['--profile', runtime.profile])]
  if (platform === 'darwin') return ['/usr/bin/open', '-g', '-a', runtime.app]
  if (runtime.kind === 'docker-desktop') return platform === 'win32' ? [runtime.app] : ['systemctl', '--user', 'start', 'docker-desktop']
  return ['pkexec', 'systemctl', 'start', 'docker.service']
}

// Colima runs lima and docker, which a desktop app does not find on its own PATH.
const colimaEnv = runtime => ({ PATH: [...new Set([posix.dirname(runtime.command), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':') })

async function start(runtime, system = localSystem()) {
  const [program, ...args] = startCommand(runtime, system.platform)
  if (system.platform === 'win32') return void await system.spawn(program, args)
  await system.run(program, args, { timeout: 300_000, ...(runtime.kind === 'colima' && { env: colimaEnv(runtime) }) })
}

function json(system, file) {
  try { return JSON.parse(system.read(file)) } catch { return undefined }
}

// Docker Desktop keeps "Start Docker Desktop when you sign in" in its settings file, under a name that changed in 4.36.
function desktopSetting(system) {
  const folder = {
    darwin: paths(system).join(system.home, 'Library', 'Group Containers', 'group.com.docker'),
    win32: paths(system).join(system.env.APPDATA || paths(system).join(system.home, 'AppData', 'Roaming'), 'Docker'),
    linux: paths(system).join(system.home, '.docker', 'desktop'),
  }[system.platform]
  for (const [file, key] of [['settings-store.json', 'AutoStart'], ['settings.json', 'autoStart']]) {
    const value = json(system, paths(system).join(folder, file))?.[key]
    if (typeof value === 'boolean') return value
  }
  return undefined
}

const launchAgent = (system, runtime) => paths(system).join(system.home, 'Library', 'LaunchAgents', label(runtime) + '.plist')
const xdgAutostart = (system, runtime) => autostartFile(label(runtime), system.env, system.home)

// What a command printed, whether it succeeded or not, or what went wrong when it printed nothing.
async function quietly(promise) {
  try { return (await promise).trim() } catch (error) { return String(error.stdout?.trim() || error.message).trim() }
}

// Whether a kind starts when the owner signs in: 'on', 'off' when the owner turned it off in that Docker's own
// settings, or 'unset'. A login item this app added counts as on.
async function signInStart(runtime, system = localSystem()) {
  if (system.platform === 'darwin' && system.exists(launchAgent(system, runtime))) return 'on'
  if (system.platform === 'linux' && system.exists(xdgAutostart(system, runtime))) return 'on'
  if (system.platform === 'win32' && /REG_SZ/.test(await quietly(system.run('reg', ['query', runKey, '/v', label(runtime)])))) return 'on'
  if (runtime.kind === 'docker-desktop') {
    if (system.platform === 'linux' && await quietly(system.run('systemctl', ['--user', 'is-enabled', 'docker-desktop'])) === 'enabled') return 'on'
    const setting = desktopSetting(system)
    return setting === undefined ? 'unset' : setting ? 'on' : 'off'
  }
  if (runtime.kind === 'colima') {
    const brew = system.platform === 'darwin'
      ? paths(system).join(system.home, 'Library', 'LaunchAgents', 'homebrew.mxcl.colima.plist')
      : paths(system).join(system.env.XDG_CONFIG_HOME || paths(system).join(system.home, '.config'), 'systemd', 'user', 'homebrew.colima.service')
    return system.exists(brew) ? 'on' : 'unset'
  }
  if (runtime.kind === 'orbstack') {
    const orb = command(system, 'orbctl')
    const value = orb && /app\.start_at_login:\s*(true|false)/.exec(await quietly(system.run(orb, ['config', 'show'])))?.[1]
    return value ? (value === 'true' ? 'on' : 'off') : 'unset'
  }
  const state = await quietly(system.run('systemctl', ['is-enabled', 'docker.service']))
  const socket = await quietly(system.run('systemctl', ['is-enabled', 'docker.socket']))
  if (state === 'enabled' || socket === 'enabled') return 'on'
  return state.startsWith('masked') ? 'off' : 'unset'
}

const runKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const escapeXml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function plist(runtime, system) {
  const args = startCommand(runtime, system.platform).map(arg => `    <string>${escapeXml(arg)}</string>`).join('\n')
  const env = runtime.kind === 'colima'
    ? `  <key>EnvironmentVariables</key>\n  <dict>\n    <key>PATH</key>\n    <string>${escapeXml(colimaEnv(runtime).PATH)}</string>\n  </dict>\n` : ''
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label(runtime)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
${env}  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`
}

// Makes a kind start when the owner signs in. Docker Desktop on Linux and Docker Engine have their own switch, which
// this turns on. Elsewhere the app adds a login item of its own that starts that Docker.
async function startAtSignIn(runtime, system = localSystem()) {
  if (system.platform === 'linux' && runtime.kind === 'docker-desktop') return void await system.run('systemctl', ['--user', 'enable', 'docker-desktop'])
  if (runtime.kind === 'engine') return void await system.run('pkexec', ['systemctl', 'enable', 'docker.service'], { timeout: 300_000 })
  if (system.platform === 'darwin') return system.write(launchAgent(system, runtime), plist(runtime, system))
  if (system.platform === 'linux') return system.write(xdgAutostart(system, runtime), autostartEntry({ name: 'Start ' + names[runtime.kind] + ' for OpenBorg', command: startCommand(runtime, 'linux') }))
  await system.run('reg', ['add', runKey, '/v', label(runtime), '/t', 'REG_SZ', '/d', '"' + runtime.app + '"', '/f'])
}

// Where the app adds its login item, to tell the owner where to remove it.
function signInPlace(runtime, platform) {
  if (runtime.kind === 'engine') return 'sudo systemctl disable docker.service turns it off.'
  if (platform === 'linux' && runtime.kind === 'docker-desktop') return 'systemctl --user disable docker-desktop turns it off.'
  if (platform === 'darwin') return 'System Settings → General → Login Items lists it as ' + label(runtime) + '.'
  if (platform === 'linux') return 'Your desktop’s startup applications list it.'
  return 'Task Manager → Startup apps lists it.'
}

// The owner's choices, kept in the app's own folder: the Docker to start, and the kinds not to ask about again.
function choices(file, system = localSystem()) {
  const saved = json(system, file) ?? {}
  const state = { runtime: typeof saved.runtime === 'string' ? saved.runtime : undefined, declined: Array.isArray(saved.declined) ? saved.declined.filter(kind => kind in names) : [] }
  return {
    get runtime() { return state.runtime },
    get declined() { return [...state.declined] },
    save(change) {
      Object.assign(state, change)
      system.write(file, JSON.stringify({ runtime: state.runtime, declined: state.declined }, null, 2) + '\n')
    },
  }
}

module.exports = { choices, contextOf, desktopSetting, fromContext, installed, label, launch, names, remembered, run, signInPlace, signInStart, start, startAndWait, startAtSignIn, startCommand }
