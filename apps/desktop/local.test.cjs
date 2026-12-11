'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { join } = require('node:path')
const { answering, composeFiles, dockerState, coreServices, dockerCommand, dockerSaid, localPassword, localProject, startLocal } = require('./local.cjs')

const container = (project, port, service = 'api') => ({
  Config: { Labels: { 'com.docker.compose.project': project, 'com.docker.compose.service': service } },
  HostConfig: { PortBindings: port ? { '4080/tcp': [{ HostIp: '127.0.0.1', HostPort: port }] } : {} },
})
const installed = [container('openborg-demo', '4090'), container('openborg', '4080'), container('other', undefined)]

test('desktop finds the Docker command outside the PATH a desktop app gets', () => {
  const homebrew = join('/opt/homebrew/bin', 'docker')
  assert.equal(dockerCommand({ PATH: '/usr/sbin' }, 'darwin', path => path === homebrew), homebrew)
  assert.equal(dockerCommand({ PATH: '/custom' }, 'linux', path => path === join('/custom', 'docker')), join('/custom', 'docker'))
  assert.equal(dockerCommand({}, 'linux', () => false), undefined)
})

test('desktop picks the installation published on the port it was asked to open', () => {
  assert.equal(localProject(installed, '4080'), 'openborg')
  assert.equal(localProject(installed, '4090'), 'openborg-demo')
  assert.equal(localProject(installed, '4100'), undefined)
  // A project name that Compose would not accept never reaches the command line.
  assert.equal(localProject([container('--file=/etc/passwd', '4080')], '4080'), undefined)
  for (const junk of [undefined, null, 'text', [null, {}, { Config: {} }]]) assert.equal(localProject(junk, '4080'), undefined)
})

// What Docker lists for an installation: its services, and two agent computers that carry the project's labels.
const listed = 'api\t\ndb\t\nruntime\t\ndispatcher\t\negress\t\nagent-image\t\nagent-image\t4d276a19\nagent-image\t66f6c85f\n'

test('desktop leaves agent computers stopped when it starts an installation', () => {
  assert.deepEqual(coreServices(listed), ['api', 'db', 'dispatcher', 'egress', 'runtime'])
  // Before any agent has a computer, the image service is one more service that runs once and exits.
  assert.deepEqual(coreServices('api\t\nagent-image\t\n'), ['agent-image', 'api'])
  assert.deepEqual(coreServices('--volumes\t\n\n api \t\n'), ['api'])
})

test('desktop starts the stopped installation and nothing else', async () => {
  const calls = []
  const run = async args => {
    calls.push(args)
    if (args[0] === 'ps') return args[1] === '-aq' ? 'aaa\nbbb\nccc\n' : listed
    if (args[0] === 'inspect') return JSON.stringify(installed)
    return ''
  }
  assert.equal(await startLocal('4080', run), undefined)
  assert.deepEqual(calls, [
    ['ps', '-aq', '--filter', 'label=com.docker.compose.service=api'],
    ['inspect', 'aaa', 'bbb', 'ccc'],
    ['ps', '-a', '--filter', 'label=com.docker.compose.project=openborg', '--format', '{{.Label "com.docker.compose.service"}}\t{{.Label "org.openborg.agent"}}'],
    ['compose', '-p', 'openborg', 'start', 'api', 'db', 'dispatcher', 'egress', 'runtime'],
  ])
})

test('desktop waits for the started server to answer', async () => {
  let calls = 0
  const request = async address => {
    assert.equal(address, 'http://localhost:4080/health')
    if (++calls < 3) throw new Error('refused')
    return { ok: true }
  }
  assert.equal(await answering('http://localhost:4080', 5, request), undefined)
  assert.equal(calls, 3)
  assert.match(await answering('http://localhost:4080', 1, async () => ({ ok: false })), /not answering yet/)
})

test('desktop says why it could not start a local installation', async () => {
  const none = await startLocal('4080', async args => args[0] === 'ps' ? '' : assert.fail('Nothing to inspect or start'))
  assert.match(none, /^Docker has no OpenBorg installed on port 4080\. /)
  const other = await startLocal('4100', async args => args[0] === 'ps' ? 'aaa\n' : args[0] === 'inspect' ? JSON.stringify(installed) : assert.fail('Nothing to start'))
  assert.match(other, /^Docker has no OpenBorg installed on port 4100\. /)
  // With Docker stopped or missing, the owner learns what to start or install, not Docker's own words.
  const stopped = await startLocal('4080', async () => { throw new Error('Docker says: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?') })
  assert.equal(stopped, 'Docker is not running. Start Docker Desktop or OrbStack, then connect.')
  const windows = await startLocal('4080', async () => { throw new Error('Docker says: error during connect: Get "http://%2F%2F.%2Fpipe%2FdockerDesktopLinuxEngine/v1.47/containers/json": open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.') })
  assert.equal(windows, 'Docker is not running. Start Docker Desktop or OrbStack, then connect.')
  const newer = await startLocal('4080', async () => { throw new Error('Docker says: failed to connect to the docker API at unix:///Users/owner/.orbstack/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /Users/owner/.orbstack/run/docker.sock: connect: no such file or directory') })
  assert.equal(newer, 'Docker is not running. Start Docker Desktop or OrbStack, then connect.')
  const missing = await startLocal('4080', async () => { throw new Error('Docker was not found on this computer.') })
  assert.equal(missing, 'Docker is not installed on this computer. To run OpenBorg here, install Docker Desktop or OrbStack.')
  const refused = await startLocal('4080', async () => { throw new Error('Docker says: permission denied') })
  assert.equal(refused, 'Docker says: permission denied', 'Other errors keep Docker\u2019s words')
})

test('desktop tells whether Docker is running, stopped or missing', async () => {
  assert.equal(await dockerState(async args => { assert.deepEqual(args.slice(0, 1), ['info']); return '29.1.0\n' }), 'running')
  assert.equal(await dockerState(async () => { throw new Error('Docker says: Cannot connect to the Docker daemon at unix:///nope.sock. Is the docker daemon running?') }), 'stopped')
  assert.equal(await dockerState(async () => { throw new Error('Docker was not found on this computer.') }), 'missing')
  assert.equal(await dockerState(async () => { throw new Error('Docker did not answer.') }), 'stopped', 'A Docker that does not answer in time is not ready')
  // As on GitHub's Ubuntu runners: the CLI succeeds with no version when its engine is unreachable.
  assert.equal(await dockerState(async () => '\n'), 'stopped')
})

test('desktop shows the error Docker gave, not its progress', () => {
  assert.equal(dockerSaid(' Container openborg-egress  Starting\n Container openborg-db-1  Starting\nError response from daemon: network abc not found\n'),
    'Error response from daemon: network abc not found')
  assert.equal(dockerSaid('\n  \n'), undefined)
})

// An installation whose Compose networks were deleted, as a network prune does to a stopped installation.
const made = { ...installed[1], Config: { Labels: { ...installed[1].Config.Labels,
  'com.docker.compose.project.working_dir': '/home/owner/openborg',
  'com.docker.compose.project.config_files': '/home/owner/openborg/docker-compose.yml,/home/owner/openborg/compose.tls.yml' } } }
const present = path => path.startsWith('/home/owner/openborg')

test('desktop finds the files an installation was made with, when they are still there', () => {
  assert.deepEqual(composeFiles(made, present), { folder: '/home/owner/openborg', files: ['/home/owner/openborg/docker-compose.yml', '/home/owner/openborg/compose.tls.yml'] })
  assert.equal(composeFiles(made, path => path !== '/home/owner/openborg/compose.tls.yml'), undefined)
  assert.equal(composeFiles(installed[1], present), undefined)
  const relative = { Config: { Labels: { 'com.docker.compose.project.working_dir': 'openborg', 'com.docker.compose.project.config_files': '--file=x' } } }
  assert.equal(composeFiles(relative, () => true), undefined)
})

test('desktop makes the containers again when a network they use was deleted, and keeps their data', async () => {
  const calls = []
  const run = async args => {
    calls.push(args)
    if (args[0] === 'ps') return args[1] === '-aq' ? 'aaa\n' : listed
    if (args[0] === 'inspect') return JSON.stringify([made])
    if (args[3] === 'start') throw new Error('Docker says: Error response from daemon: failed to set up container networking: network 57c5 not found')
    return ''
  }
  assert.equal(await startLocal('4080', run, present), undefined)
  assert.deepEqual(calls.at(-1), ['compose', '-p', 'openborg', '--project-directory', '/home/owner/openborg',
    '-f', '/home/owner/openborg/docker-compose.yml', '-f', '/home/owner/openborg/compose.tls.yml', 'up', '-d', '--no-build', '--force-recreate', 'api', 'db', 'dispatcher', 'egress', 'runtime'])
  // Without the files, it says what to do. Any other failure is reported as it was.
  assert.match(await startLocal('4080', run, () => false), /network 57c5 not found\. Run docker compose up -d in your OpenBorg folder\.$/)
  const busy = async args => args[3] === 'start' ? Promise.reject(new Error('Docker says: port is already allocated')) : run(args)
  assert.equal(await startLocal('4080', busy, present), 'Docker says: port is already allocated')
  assert.ok(!calls.some(args => args.includes('down') || args.includes('rm') || args.includes('-v')))
})

test('desktop reads the owner password from the .env file of the installation on that port', async () => {
  const running = { ...made, State: { Running: true } }
  const run = async args => args[0] === 'ps' ? 'aaa\n' : JSON.stringify([running, { ...installed[0], State: { Running: true } }])
  const env = text => path => { assert.equal(path, join('/home/owner/openborg', '.env')); return text }
  assert.deepEqual(await localPassword('4080', run, env('OPENBORG_PORT=4080\nOPENBORG_PASSWORD=abc123\n')), { folder: '/home/owner/openborg', password: 'abc123' })
  assert.equal((await localPassword('4080', run, env('OPENBORG_PASSWORD = "quoted value"\r\n')))?.password, 'quoted value')
  assert.equal((await localPassword('4080', run, env("OPENBORG_PASSWORD='old'\nOPENBORG_PASSWORD=new\n")))?.password, 'new')
  // No password, no file, another port, or an installation without a recorded folder: nothing to offer.
  assert.equal(await localPassword('4080', run, env('# OPENBORG_PASSWORD=commented\nOPENBORG_PASSWORD=\n')), undefined)
  assert.equal(await localPassword('4080', run, () => { throw new Error('ENOENT') }), undefined)
  assert.equal(await localPassword('4100', run, env('OPENBORG_PASSWORD=x')), undefined)
  assert.equal(await localPassword('4090', run, () => assert.fail('No folder to read')), undefined)
  // A stopped installation does not hold its port, so another program could be listening there.
  const stopped = async args => args[0] === 'ps' ? 'aaa\n' : JSON.stringify([made])
  assert.equal(await localPassword('4080', stopped, () => assert.fail('Nothing to read for a stopped installation')), undefined)
})

test('desktop puts the old .env back when Docker cannot restart OpenBorg with the new one', async () => {
  const { changeEnv } = require('./local.cjs')
  const { join } = require('node:path')
  const install = { project: 'openborg', folder: '/home/owner/openborg', files: ['/home/owner/openborg/docker-compose.yml'] }
  const written = []
  let calls = 0
  const write = (file, text) => written.push([file, text])
  await changeEnv(install, 'old', 'new', { write, apply: async () => { calls++ } })
  assert.deepEqual(written, [[join('/home/owner/openborg', '.env'), 'new']])
  written.length = 0
  await assert.rejects(changeEnv(install, 'old', 'new', { write, apply: async () => { calls++; throw new Error('Docker says: no space left') } }),
    /so its \.env file is as it was\. Docker says: no space left/)
  assert.deepEqual(written.map(([, text]) => text), ['new', 'old'], 'The old file comes back')
  assert.equal(calls, 3, 'It restarts OpenBorg with the old file too')
})

test('desktop finds the Docker bridge address that host-gateway names', async () => {
  const { dockerBridge } = require('./local.cjs')
  const asked = []
  assert.equal(await dockerBridge(async args => { asked.push(args); return '172.17.0.1 fd00::1 \n' }), '172.17.0.1')
  assert.deepEqual(asked[0].slice(0, 3), ['network', 'inspect', 'bridge'])
  assert.equal(await dockerBridge(async () => '\n'), undefined)
  assert.equal(await dockerBridge(async () => '0.0.0.0'), undefined, 'Never every interface')
  assert.equal(await dockerBridge(async () => '0.0.0.0; rm -rf /'), undefined)
  assert.equal(await dockerBridge(async () => { throw new Error('Docker did not answer.') }), undefined)
})

test('desktop makes its own OpenBorg with fresh secrets, and starts it from its Compose files without a .env file', async () => {
  const { freePort, newOwn, ownEnv, startOwn } = require('./local.cjs')
  const { mkdtempSync, readdirSync, readFileSync: read } = require('node:fs')
  const { tmpdir } = require('node:os')
  const one = newOwn(4090)
  const two = newOwn(4091)
  assert.equal(one.project, 'openborg-desktop')
  assert.equal(one.port, '4090')
  for (const name of ['OPENBORG_PASSWORD', 'RUNTIME_OWNER_TOKEN', 'RUNTIME_RUN_TOKEN', 'OPENBORG_VAULT_KEY', 'POSTGRES_PASSWORD']) {
    assert.match(one.secrets[name], /^[0-9a-f]{36,64}$/)
    assert.notEqual(one.secrets[name], two.secrets[name])
  }
  assert.notEqual(one.secrets.RUNTIME_OWNER_TOKEN, one.secrets.RUNTIME_RUN_TOKEN)

  const env = ownEnv(one, { version: '1.31.0', manager: { OPENBORG_KEY_MANAGER: 'desktop' } })
  assert.equal(env.OPENBORG_PASSWORD, one.secrets.OPENBORG_PASSWORD)
  assert.equal(env.OPENBORG_KEY_MANAGER, 'desktop')
  assert.equal(env.OPENBORG_VERSION, '1.31.0')
  assert.equal(env.OPENBORG_ORIGIN, 'http://localhost:4090')
  assert.equal(env.OPENBORG_EGRESS_CONTAINER, 'openborg-desktop-egress')
  assert.equal(env.OPENBORG_COMPUTERS_ON, '1')
  // Keys from the shell the app was started in do not reach it: the app's keys are the only ones.
  assert.equal(env.ANTHROPIC_API_KEY, '')

  const folder = mkdtempSync(require('node:path').join(tmpdir(), 'openborg-own-'))
  const calls = []
  const files = { 'docker-compose.yml': 'services: {}\n', 'compose.images.yml': 'services: {}\n' }
  assert.equal(await startOwn(one, { folder, files, env }, async (args, timeout, given) => { calls.push({ args, given }) }), undefined)
  assert.deepEqual(readdirSync(folder).sort(), ['compose.images.yml', 'docker-compose.yml'])
  assert.equal(read(require('node:path').join(folder, 'docker-compose.yml'), 'utf8'), 'services: {}\n')
  assert.deepEqual(calls[0].args.slice(0, 5), ['compose', '-p', 'openborg-desktop', '--project-directory', folder])
  assert.deepEqual(calls[0].args.slice(-4), ['up', '-d', '--no-build', '--wait'])
  assert.equal(calls[0].given, env)
  // Docker stopped says what to do; another failure keeps Docker's words.
  assert.equal(await startOwn(one, { folder, files, env }, async () => { throw new Error('Docker says: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?') }),
    'Docker is not running. Start Docker Desktop or OrbStack, then connect.')
  assert.equal(await startOwn(one, { folder, files, env }, async () => { throw new Error('Docker says: pull access denied') }), 'Docker says: pull access denied')

  // A port in use is passed over.
  const server = require('node:net').createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const taken = server.address().port
  try {
    assert.equal(await freePort(taken), taken + 1)
  } finally {
    server.close()
  }
})

test('desktop runs Docker with a PATH that finds its helpers, as when the app is opened from the Finder', () => {
  const { dockerPath } = require('./local.cjs')
  const { delimiter } = require('node:path')
  // OrbStack links /usr/local/bin/docker into its app, beside docker-credential-osxkeychain.
  const orbstack = '/Applications/OrbStack.app/Contents/MacOS/xbin'
  const folders = dockerPath('/usr/local/bin/docker', { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, () => orbstack + '/docker').split(delimiter)
  for (const folder of ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', orbstack]) assert.ok(folders.includes(folder), folder)
  assert.equal(new Set(folders).size, folders.length)
  // A command that is not a link still works.
  assert.ok(dockerPath('/custom/docker', { PATH: '' }, () => { throw new Error('ENOENT') }).split(delimiter).includes('/custom'))
})
