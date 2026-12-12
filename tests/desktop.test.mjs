import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { _electron } from 'playwright-core'
import { openaiFixture } from './openai-fixture.mjs'
import { ownerClient, waitFor } from './owner-client.mjs'

const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url))
const desktop = new URL('../apps/desktop', import.meta.url)
const origin = process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080'
// The deployment's Compose files: COMPOSE_FILE when it names them, as it does for a second local stack.
const composeFiles = process.env.COMPOSE_FILE ? [] : ['-f', 'docker-compose.yml', '-f', 'tests/compose.yml']

// Starts the desktop app with its own profile.
async function openLauncher(t, env = {}) {
  const profile = await mkdtemp(join(tmpdir(), 'openborg-desktop-'))
  let electron
  t.after(async () => {
    await electron?.close()
    await rm(profile, { recursive: true, force: true })
  })
  const installer = process.env.OPENBORG_TEST_DESKTOP_PATH
  electron = await _electron.launch({
    executablePath: installer || requireDesktop('electron'),
    args: [...(installer ? [] : [fileURLToPath(desktop)]), '--user-data-dir=' + profile],
    // A Linux autostart entry goes to this profile, not the computer's own.
    env: { ...process.env, XDG_CONFIG_HOME: profile, ...env },
    chromiumSandbox: true,
  })
  return { electron, launcher: await electron.firstWindow(), profile }
}

// The server form is under Connect to another server…, unless the app connected to a server before.
async function fillServer(launcher, address) {
  if (!await launcher.getByLabel('Server address').isVisible()) await launcher.getByText('Connect to another server…', { exact: true }).click()
  await launcher.getByLabel('Server address').fill(address)
}

// Starts the desktop app, connects to the server, and signs in.
async function openWorkspace(t, { withEnvPassword = false } = {}) {
  const { electron, launcher } = await openLauncher(t)
  await fillServer(launcher, origin)
  const opening = electron.waitForEvent('window')
  await launcher.getByRole('button', { name: 'Connect', exact: true }).click()
  const page = await opening
  if (withEnvPassword) {
    // The app signs in with the password from the installation's .env file. The page never holds it.
    await page.getByRole('button', { name: /^Use the password from .*\.env$/ }).click()
  } else {
    await page.getByLabel('Owner password').fill(process.env.OPENBORG_PASSWORD)
    const signingIn = page.waitForResponse(response => new URL(response.url()).pathname === '/api/login')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    assert.equal((await signingIn).status(), 200, 'Owner sign-in')
  }
  await page.getByLabel('Owner password').waitFor({ state: 'hidden' })
  return { electron, page }
}

test('the launcher names itself and says when Docker cannot run OpenBorg on this computer', async t => {
  // A Docker whose engine does not answer, as when Docker Desktop or OrbStack is not running.
  const { electron, launcher } = await openLauncher(t, { DOCKER_HOST: 'unix:///nonexistent/openborg-test-docker.sock', OPENBORG_DESKTOP_KEY_PORT: '4071' })
  assert.equal(await launcher.title(), 'OpenBorg Launcher')
  await launcher.getByRole('heading', { name: 'OpenBorg Launcher', exact: true }).waitFor()
  const note = launcher.locator('#docker')
  await note.getByText('Docker is not running. Start Docker Desktop or OrbStack, then connect.', { exact: true }).waitFor().catch(async error => {
    // What the launcher was told, for a failure on a computer where Docker answers differently.
    const said = await electron.evaluate(() => process.getBuiltinModule('node:child_process').execFileSync('sh', ['-c', 'echo "DOCKER_HOST=$DOCKER_HOST PATH=$PATH"; docker info --format "{{.ServerVersion}}" 2>&1; echo "exit=$?"'], { encoding: 'utf8' }))
    throw new Error(error.message + '\nDocker said: ' + said + '\nThe launcher was told: ' + JSON.stringify(await launcher.evaluate(() => window.openborgLauncher.own())))
  })
  assert.equal(await launcher.getByRole('button', { name: 'Start OpenBorg', exact: true }).isDisabled(), true)
  // Connecting to this computer says the same, instead of Docker's own words.
  await fillServer(launcher, 'http://localhost:4999')
  await launcher.getByRole('button', { name: 'Connect', exact: true }).click()
  await launcher.locator('#status').getByText(/Docker is not running\. Start Docker Desktop or OrbStack, then connect\.$/).waitFor({ timeout: 60_000 })
})

test('the launcher shows the Docker note only when Docker does not answer, and asks for a model key before it starts OpenBorg', async t => {
  const { launcher } = await openLauncher(t, { OPENBORG_DESKTOP_KEY_PORT: '4071' })
  await launcher.getByRole('heading', { name: 'OpenBorg Launcher', exact: true }).waitFor()
  // The hint shows once the launcher's check has answered.
  await launcher.getByText('Add a model key in the Key vault to start.', { exact: true }).waitFor()
  // Docker answers on Linux and macOS test machines, but not on GitHub's Windows runners.
  let version = ''
  try { version = execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch {}
  assert.equal(await launcher.locator('#docker').isVisible(), !version, 'Docker ' + (version || 'does not answer'))
  assert.equal(await launcher.getByRole('button', { name: 'Start OpenBorg', exact: true }).isDisabled(), true)
  // The address form waits under its link, and the window grows to show all of it.
  assert.equal(await launcher.getByLabel('Server address').isVisible(), false)
  await launcher.getByText('Connect to another server…', { exact: true }).click()
  await launcher.waitForFunction(() => document.querySelector('footer').getBoundingClientRect().bottom <= window.innerHeight)
  assert.ok(await launcher.getByRole('button', { name: 'Connect', exact: true }).isVisible())
})

test('Start OpenBorg makes an OpenBorg on this computer, without a .env file or password, and opens it again next time', {
  timeout: 1_500_000, skip: !process.env.OPENBORG_TEST_DESKTOP_START && 'Set OPENBORG_TEST_DESKTOP_START=1 where the images of this version are in local Docker',
}, async t => {
  const project = 'openborg-desktop-test-' + Date.now()
  const profile = await mkdtemp(join(tmpdir(), 'openborg-desktop-'))
  const installer = process.env.OPENBORG_TEST_DESKTOP_PATH
  // The app's own key port may be held by an OpenBorg desktop app on this computer, so the test uses another.
  // An app opened from the Finder or a desktop menu gets the system's short PATH, not the shell's.
  const env = { ...process.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', XDG_CONFIG_HOME: profile, OPENBORG_DESKTOP_PROJECT: project, OPENBORG_DESKTOP_KEY_PORT: '4071' }
  const launch = () => _electron.launch({
    executablePath: installer || requireDesktop('electron'),
    args: [...(installer ? [] : [fileURLToPath(desktop)]), '--user-data-dir=' + profile], env, chromiumSandbox: true,
  })
  let electron
  t.after(async () => {
    await electron?.close()
    execFileSync('docker', ['compose', '-p', project, 'down', '-v', '--remove-orphans'], { stdio: 'ignore', timeout: 300_000 })
    await rm(profile, { recursive: true, force: true })
  })
  electron = await launch()
  // Linux without a keyring asks before it keeps keys unencrypted; the owner agrees.
  await electron.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }) })
  const launcher = await electron.firstWindow()
  const start = launcher.getByRole('button', { name: 'Start OpenBorg', exact: true })
  await launcher.getByText('Add a model key in the Key vault to start.', { exact: true }).waitFor()

  // The Key vault opens from the launcher, and a key there lets OpenBorg start.
  const vaultOpening = electron.waitForEvent('window')
  await launcher.getByRole('button', { name: 'Key vault', exact: true }).click()
  const vault = await vaultOpening
  assert.equal(await vault.title(), 'Key vault')
  await vault.getByLabel('Provider', { exact: true }).selectOption('anthropic')
  await vault.getByLabel('Name', { exact: true }).fill('Team key')
  await vault.getByLabel('Key', { exact: true }).fill('sk-ant-desktop-start-' + Date.now())
  await vault.getByRole('button', { name: 'Add key', exact: true }).click()
  await vault.getByText('Team key', { exact: false }).first().waitFor()
  await vault.close()
  await launcher.waitForFunction(() => !document.querySelector('#start').disabled)

  // Nobody types an address or a password: the workspace opens signed in.
  const workspace = timeout => waitFor(() => electron.windows().find(window => window.url().startsWith('http')), 'the workspace window', timeout)
  await start.click()
  let page = await workspace(1_200_000)
  await page.getByRole('heading', { name: 'Create your first agent' }).waitFor({ timeout: 120_000 })
  assert.equal(await page.getByLabel('Owner password').count(), 0)
  const origin = new URL(page.url()).origin
  assert.notEqual(origin, 'http://localhost:4080')
  // The app keeps its keys, and its folder holds only the Compose files.
  assert.deepEqual(await page.evaluate(async () => (await fetch('/api/managed')).json()), { sharedKeys: true, keyManager: 'desktop' })
  const folder = join(profile, 'openborg')
  assert.deepEqual((await readdir(folder)).sort(), ['compose.images.yml', 'docker-compose.yml'])
  const running = execFileSync('docker', ['compose', '-p', project, 'ps', '--format', '{{.Service}}'], { encoding: 'utf8' }).split(/\s+/).filter(Boolean).sort()
  assert.deepEqual(running, ['api', 'db', 'dispatcher', 'egress', 'runtime'])

  // While it runs, the launcher offers to open it.
  await page.close()
  await launcher.getByRole('button', { name: 'Open OpenBorg', exact: true }).waitFor()

  // Opening the app again opens the same OpenBorg again, signed in.
  await electron.close()
  electron = await launch()
  page = await workspace(300_000)
  await page.getByRole('heading', { name: 'Create your first agent' }).waitFor({ timeout: 120_000 })
  assert.equal(new URL(page.url()).origin, origin)
})

test('the desktop client opens links to other sites in the system browser', { timeout: 60_000 }, async t => {
  const { electron, page } = await openWorkspace(t)
  // Record what would reach the system browser instead of opening it.
  await electron.evaluate(({ shell }) => {
    globalThis.openedLinks = []
    shell.openExternal = async link => { globalThis.openedLinks.push(link) }
  })
  const windows = electron.windows().length
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('dialog', { name: 'Settings', exact: true }).getByRole('button', { name: 'Desktop app', exact: true }).click()
  const downloads = page.getByRole('dialog', { name: 'Desktop app', exact: true })
  const opened = []
  for (const name of ['Linux · Debian / Ubuntu', 'Release notes']) {
    const link = downloads.getByRole('link', { name })
    opened.push(await link.getAttribute('href'))
    await link.click()
  }
  assert.ok(opened.every(link => link.startsWith('https://github.com/ktamas77/openborg/releases/')), opened.join(' '))
  await waitFor(async () => (await electron.evaluate(() => globalThis.openedLinks)).length >= opened.length,
    'the links to reach the system browser', 10_000)
  assert.deepEqual(await electron.evaluate(() => globalThis.openedLinks), opened)
  // The workspace stays where it was, and no extra window opened.
  assert.equal(electron.windows().length, windows)
  assert.equal(new URL(page.url()).origin, new URL(origin).origin)
})

test('the desktop client offers a newer version and updates only when the owner chooses', { timeout: 60_000 }, async t => {
  const { electron, launcher } = await openLauncher(t)
  // An installed app asks the real releases when it starts. Let that finish, then play the release's part here.
  const supported = await electron.evaluate(async ({ app, dialog, Notification }) => {
    // The updater the app itself loaded, found from the app's own folder.
    const { autoUpdater } = process.mainModule.require('node:module').createRequire(app.getAppPath() + '/')('electron-updater')
    while (autoUpdater.checkForUpdatesPromise) await new Promise(resolve => setTimeout(resolve, 200))
    const seen = globalThis.updateTest = { asked: [], answers: [], calls: [], notices: [], updater: autoUpdater }
    autoUpdater.checkForUpdates = async () => { seen.calls.push('check'); return {} }
    autoUpdater.downloadUpdate = async () => { seen.calls.push('download'); return [] }
    autoUpdater.quitAndInstall = () => { seen.calls.push('install') }
    dialog.showMessageBox = async (...given) => {
      const options = given.at(-1)
      seen.asked.push(options.message)
      return { response: options.buttons.indexOf(seen.answers.shift()) }
    }
    Notification.prototype.show = function () { seen.notices.push(this.title) }
    return Notification.isSupported()
  })
  const release = (event, detail) => electron.evaluate((_electron, given) => { globalThis.updateTest.updater.emit(...given) }, [event, detail])
  const answer = (...answers) => electron.evaluate((_electron, given) => { globalThis.updateTest.answers = given }, answers)
  const seen = () => electron.evaluate(() => ({ ...globalThis.updateTest, updater: undefined }))
  const update = launcher.locator('#update')
  const offers = label => waitFor(async () => (await update.textContent()) === label, 'the launcher to offer ' + label, 15_000)

  // An installed app knows where its releases are, and on Linux that it came from a .deb, which is how it updates.
  if (process.env.OPENBORG_TEST_DESKTOP_PATH) {
    const resources = await electron.evaluate(() => process.resourcesPath)
    assert.match(await readFile(join(resources, 'app-update.yml'), 'utf8'), /^provider: github$/m)
    if (process.platform === 'linux') assert.equal((await readFile(join(resources, 'package-type'), 'utf8')).trim(), 'deb')
  }
  await launcher.getByText('Version ' + requireDesktop('./package.json').version, { exact: true }).waitFor()
  await release('update-available', { version: '99.0.0' })
  await offers('Update to 99.0.0…')
  assert.equal(await electron.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('update').label), 'Update to 99.0.0…')
  assert.deepEqual((await seen()).notices, supported ? ['OpenBorg 99.0.0 is available'] : [])
  // Finding a newer version downloads nothing.
  assert.deepEqual((await seen()).calls, [])

  await answer('Update')
  await update.click()
  await offers('Downloading 99.0.0… 0%')
  assert.ok(await update.isDisabled())
  await release('download-progress', { percent: 50 })
  await offers('Downloading 99.0.0… 50%')
  assert.deepEqual((await seen()).calls, ['download'])

  // A download that does not carry OpenBorg's signature is never installed, and the owner hears why. A signed update
  // installing is rehearsed in desktop-update.test.mjs with a key of its own.
  await answer('Close')
  await release('update-downloaded', { version: '99.0.0', downloadedFile: join(tmpdir(), 'OpenBorg-99.0.0-not-an-installer.exe') })
  await offers('Update to 99.0.0…')
  assert.deepEqual((await seen()).asked, ['OpenBorg 99.0.0 is available', 'Could not update OpenBorg'])
  assert.deepEqual((await seen()).calls, ['download'])
})

// Needs Docker and the Compose deployment on the computer that runs the test, so the run has to ask for it.
test('the desktop client starts a stopped local OpenBorg when it connects', {
  timeout: 180_000, skip: !process.env.OPENBORG_TEST_LOCAL_START && 'Set OPENBORG_TEST_LOCAL_START=1 where the deployment runs in local Docker',
}, async t => {
  const compose = (...args) => execFileSync('docker', ['compose', ...composeFiles, ...args], {
    encoding: 'utf8', timeout: 90_000, stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => compose('start', 'api'))
  compose('stop', 'api')
  await assert.rejects(fetch(origin + '/health', { signal: AbortSignal.timeout(5000) }), 'The stopped deployment still answers')
  // Connecting starts the deployment again and opens the workspace, where the owner signs in with the password from
  // its .env file.
  const { page } = await openWorkspace(t, { withEnvPassword: true })
  assert.equal((await fetch(origin + '/health')).status, 200)
  // Only the sign-in page itself may ask: any other page of the server, such as a file an agent wrote, gets nothing.
  await page.goto(origin + '/health')
  assert.equal(await page.evaluate(() => window.openborgDesktop.localPassword()), undefined)
  await assert.rejects(page.evaluate(() => window.openborgDesktop.signInLocally()), /Sign in from OpenBorg on this computer/)
  // Nor can such a page pass for the sign-in page by changing its own address.
  await page.evaluate(() => history.pushState(null, '', '/'))
  assert.equal(await page.evaluate(() => window.openborgDesktop.localPassword()), undefined)
  await assert.rejects(page.evaluate(() => window.openborgDesktop.signInLocally()), /Sign in from OpenBorg on this computer/)
})

test('the launcher starts the Docker the owner chooses, then the stopped local OpenBorg, and offers to start that Docker at sign-in', {
  timeout: 120_000, skip: process.platform === 'win32' && 'The stand-in Docker and Colima are shell scripts',
}, async t => {
  // A stand-in docker command whose engine answers once the stand-in colima has started it, and only through the colima
  // context, which Colima creates on its first start, as it does for real. It records each call with the context it
  // ran in, and knows one stopped OpenBorg, published on `port`.
  const bin = await mkdtemp(join(tmpdir(), 'openborg-docker-start-'))
  const port = await new Promise(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)) }) })
  const server = createServer((request, response) => response.end(request.url === '/health' ? 'ok' : '<!doctype html><title>OpenBorg</title><h1>Stand-in OpenBorg</h1>'))
  t.after(async () => {
    server.close()
    await rm(bin, { recursive: true, force: true })
  })
  const container = JSON.stringify([{ Config: { Labels: { 'com.docker.compose.project': 'openborg-docker-start' } }, HostConfig: { PortBindings: { '4080/tcp': [{ HostPort: String(port) }] } } }])
  await writeFile(join(bin, 'docker'), `#!/bin/sh
here=$(dirname "$0")
echo "\${DOCKER_CONTEXT:-current} $*" >> "$here/docker-calls"
case "$1" in
  info) [ -e "$here/up" ] && [ "$DOCKER_CONTEXT" = colima ] && echo 27.0.0 && exit 0
    echo 'Cannot connect to the Docker daemon at unix:///nonexistent/docker.sock. Is the docker daemon running?' >&2; exit 1 ;;
  context) if [ "$2" = ls ]; then echo default; if [ -e "$here/up" ]; then echo colima; fi; else echo default; fi ;;
  ps) if [ "$2" = -aq ]; then echo stand-in-api; else printf 'api\\t\\ndb\\t\\n'; fi ;;
  inspect) echo '${container}' ;;
  compose) touch "$here/compose-started" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`, { mode: 0o755 })
  await writeFile(join(bin, 'colima'), '#!/bin/sh\necho "$*" >> "$(dirname "$0")/colima-calls"\ntouch "$(dirname "$0")/up"\n', { mode: 0o755 })

  const { electron, launcher, profile } = await openLauncher(t, { PATH: bin + ':' + process.env.PATH, DOCKER_HOST: '', OPENBORG_DESKTOP_KEY_PORT: '4071' })
  // Two Dockers are installed, whatever this computer has, and the owner picks Colima and says yes to sign-in. The app
  // starts Colima for real; reading and writing the computer's sign-in settings is the unit tests' part.
  await electron.evaluate(({ app, dialog }, { colima, answers }) => {
    const dockers = process.mainModule.require('node:module').createRequire(app.getAppPath() + '/')('./docker-runtime.cjs')
    const seen = globalThis.dockerTest = { asked: [], signIn: [] }
    dockers.installed = () => [
      { kind: 'orbstack', name: 'OrbStack', app: '/nonexistent/OrbStack.app' },
      { kind: 'colima', name: 'Colima', command: colima, profile: 'default' },
    ]
    dockers.signInStart = async () => 'unset'
    dockers.startAtSignIn = async docker => { seen.signIn.push(docker.kind) }
    dialog.showMessageBox = async (...given) => {
      const options = given.at(-1)
      seen.asked.push({ message: options.message, buttons: options.buttons })
      return { response: options.buttons.indexOf(answers[options.message]), checkboxChecked: true }
    }
  }, { colima: join(bin, 'colima'), answers: { 'Which Docker should run OpenBorg?': 'Colima', 'Start Colima when you sign in to this computer?': 'Start at sign-in' } })

  const opening = electron.waitForEvent('window')
  await fillServer(launcher, 'http://localhost:' + port)
  await launcher.getByRole('button', { name: 'Connect', exact: true }).click()
  // OpenBorg answers once Compose has started it.
  await waitFor(() => readFile(join(bin, 'compose-started')).then(() => true, () => false), 'Compose to start OpenBorg', 60_000)
  server.listen(port, '127.0.0.1')
  const page = await opening
  await page.getByRole('heading', { name: 'Stand-in OpenBorg' }).waitFor({ timeout: 60_000 })
  const seen = () => electron.evaluate(() => globalThis.dockerTest)
  await waitFor(async () => (await seen()).signIn.length, 'the sign-in offer', 15_000)

  assert.deepEqual((await seen()).asked, [
    { message: 'Which Docker should run OpenBorg?', buttons: ['OrbStack', 'Colima', 'Cancel'] },
    { message: 'Start Colima when you sign in to this computer?', buttons: ['Start at sign-in', 'No'] },
  ])
  assert.deepEqual((await seen()).signIn, ['colima'])
  assert.equal(await readFile(join(bin, 'colima-calls'), 'utf8'), 'start\n')
  // Once Colima runs, the app uses its context, and Compose starts the stopped OpenBorg's own services there.
  const calls = (await readFile(join(bin, 'docker-calls'), 'utf8')).trim().split('\n')
  assert.ok(calls.includes('colima compose -p openborg-docker-start start api db'), calls.join('\n'))
  // Always start this one: the choice is kept for next time.
  assert.equal(JSON.parse(await readFile(join(profile, 'docker.json'), 'utf8')).runtime, 'colima')
})

test('the desktop app connects no OpenBorg when another program holds the port for its keys', { timeout: 60_000 }, async t => {
  const squatter = createServer((_request, response) => response.end())
  await new Promise((resolve, reject) => squatter.once('error', reject).listen(4070, '127.0.0.1', resolve))
  t.after(() => squatter.close())
  const { electron } = await openLauncher(t)
  const opening = electron.waitForEvent('window')
  await electron.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('model-keys').click())
  const keys = await opening
  await keys.getByText(/Port 4070 on 127\.0\.0\.1 is in use by another program/).waitFor()
  // A port no OpenBorg uses, so that nothing could change even if the app went on.
  await keys.getByLabel('Port', { exact: true }).fill('9')
  await keys.getByRole('button', { name: 'Use these keys', exact: true }).click()
  await keys.getByRole('button', { name: 'Use these keys', exact: true }).and(keys.locator(':enabled')).waitFor()
  await keys.getByText(/is in use by another program/).waitFor()
  assert.equal(await keys.getByText(/uses these keys/).count(), 0)
})

test('the desktop app keeps the model keys of the local OpenBorg, and agents use the key chosen for them', {
  timeout: 300_000, skip: !process.env.OPENBORG_TEST_LOCAL_START && 'Set OPENBORG_TEST_LOCAL_START=1 where the deployment runs in local Docker',
}, async t => {
  const envFile = new URL('../.env', import.meta.url)
  const original = await readFile(envFile, 'utf8')
  const compose = (...args) => execFileSync('docker', ['compose', ...composeFiles, ...args], {
    encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(async () => {
    await writeFile(envFile, original)
    compose('up', '-d', '--no-build', 'api', 'dispatcher')
    await waitFor(async () => (await fetch(origin + '/health').catch(() => undefined))?.ok, 'OpenBorg after the test')
  })
  const { electron, launcher, profile } = await openLauncher(t)
  // The owner confirms each change in a dialog of the app.
  await electron.evaluate(({ dialog }) => {
    globalThis.asked = []
    dialog.showMessageBox = async (_window, options) => { globalThis.asked.push(options.message); return { response: 0 } }
  })
  const opening = electron.waitForEvent('window')
  await electron.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('model-keys').click())
  const keys = await opening
  await keys.getByText('No keys yet.', { exact: true }).waitFor()
  // Only what applies shows: the endpoint for a compatible key, and the login choice once the app keeps keys.
  assert.equal(await keys.getByLabel('Endpoint', { exact: true }).isVisible(), false)
  assert.equal(await keys.getByRole('checkbox', { name: /Open at login/ }).isVisible(), false)
  assert.equal(await keys.evaluate(() => typeof window.openborgLauncher), 'undefined')
  // A real key, given for a live check, completes the task. A made-up one shows where the call went.
  const live = process.env.OPENBORG_LIVE_DESKTOP_ANTHROPIC_KEY
  const secret = live || 'sk-ant-desktop-test-' + Date.now()
  await keys.getByLabel('Provider', { exact: true }).selectOption('anthropic')
  await keys.getByLabel('Name', { exact: true }).fill('Team key')
  await keys.getByLabel('Key', { exact: true }).fill(secret)
  await keys.getByRole('button', { name: 'Add key', exact: true }).click()
  await keys.getByText('Anthropic · ends in ' + secret.slice(-4) + ' · 0 today', { exact: true }).waitFor()
  // Without a keyring, as on a bare Linux, nothing is kept unencrypted until the owner agrees.
  const plain = await keys.locator('#keychain').isVisible()
  assert.equal((await electron.evaluate(() => globalThis.asked)).includes('Keep the model keys without encryption?'), plain)
  assert.ok(!(await keys.content()).includes(secret), 'The window never shows a whole key')

  await keys.getByLabel('Port', { exact: true }).fill(new URL(origin).port || '80')
  await keys.getByRole('button', { name: 'Use these keys', exact: true }).click()
  await keys.getByText(/uses these keys/).waitFor({ timeout: 240_000 })
  const connected = await readFile(envFile, 'utf8')
  assert.doesNotMatch(connected, /^\s*(ANTHROPIC|OPENAI|XAI|GEMINI|OPENROUTER)_API_KEY\s*=/m, 'No provider key stays in .env')
  assert.match(connected, /^OPENBORG_KEY_MANAGER=desktop$/m)
  await waitFor(async () => (await fetch(origin + '/health').catch(() => undefined))?.ok, 'OpenBorg with the desktop keys')

  // The API reaches the app where Docker names the host. When it cannot, say what each side sees.
  const reach = compose('exec', '-T', 'api', 'node', '-e',
    "fetch('http://host.docker.internal:4070/settings').then(r => console.log('status ' + r.status), e => console.log('failed ' + (e.cause?.code ?? e.message)))").trim()
  if (reach !== 'status 404') {
    const shell = command => { try { return execFileSync('sh', ['-c', command], { encoding: 'utf8', timeout: 10_000 }) } catch (error) { return String(error.message) } }
    assert.fail('The API could not reach the desktop app: ' + reach + '\napp: ' + await keys.locator('#status').textContent()
      + '\nhosts: ' + compose('exec', '-T', 'api', 'getent', 'hosts', 'host.docker.internal').trim()
      + '\ndocker0: ' + shell('ip -4 addr show docker0') + '\nlistening: ' + shell('ss -ltnp | grep 4070'))
  }
  const owner = ownerClient(origin)
  await owner.login()
  assert.deepEqual(await owner.request('/api/managed'), { sharedKeys: true, keyManager: 'desktop' })
  const agent = await owner.request('/api/agents', { name: 'Desktop keys ' + Date.now() }, 201)
  const listed = await owner.request('/api/agents/' + agent.id + '/cloud-keys')
  assert.deepEqual(listed.map(key => [key.name, key.provider, key.selected]), [['Team key', 'anthropic', false]])
  assert.ok(!JSON.stringify(listed).includes(secret), 'OpenBorg never holds the key')
  // The owner chooses the key for the agent in its model settings, in the workspace of the same app.
  await fillServer(launcher, origin)
  const workspace = electron.waitForEvent('window')
  await launcher.getByRole('button', { name: 'Connect', exact: true }).click()
  const page = await workspace
  await page.getByLabel('Owner password').fill(process.env.OPENBORG_PASSWORD)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: agent.name }).first().click()
  // Under the agent's name: the key its calls use (the provider's first until the owner chooses) and the model.
  await page.getByRole('button', { name: 'Change key and model (Team key, ' + agent.model + ')', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Agent key and model' })
  const picker = dialog.getByLabel('Key', { exact: true })
  await dialog.getByText('The OpenBorg desktop app on this computer keeps the model keys.', { exact: true }).waitFor()
  // Every key of the app is listed, grouped by provider, and the choice is saved with the model.
  await picker.locator('optgroup[label="Anthropic"] option', { hasText: 'Team key' }).waitFor({ state: 'attached' })
  await picker.selectOption({ label: 'Team key' })
  assert.equal(await dialog.getByLabel('Provider', { exact: true }).inputValue(), 'anthropic')
  await dialog.getByRole('button', { name: 'Save model' }).click()
  await waitFor(async () => (await owner.request('/api/agents/' + agent.id + '/cloud-keys')).find(key => key.name === 'Team key')?.selected, 'the chosen key')
  await page.getByRole('button', { name: 'Change key and model (Team key, ' + agent.model + ')', exact: true }).waitFor()
  await page.getByRole('button', { name: 'Start computer' }).click()
  await page.getByLabel('Read-only Linux desktop').locator('canvas').waitFor({ timeout: 90_000 })
  // The model call goes through the app, which adds the key. Anthropic refuses a made-up key, so the run says so.
  const run = await owner.request('/api/agents/' + agent.id + '/runs', { prompt: 'Reply with the word hello and nothing else.' }, 201)
  const finished = await waitFor(async () => {
    const runs = await owner.request('/api/agents/' + agent.id + '/runs')
    const found = (runs.runs ?? runs).find(item => item.id === run.id)
    return ['completed', 'failed'].includes(found?.status) && found
  }, 'the run through the desktop app', 180_000)
  if (live) assert.equal(finished.status, 'completed', finished.error)
  else assert.equal(finished.error, 'Anthropic API request failed (HTTP 401)')

  // On a Mac, Touch ID can guard changes: a refused prompt changes nothing. Elsewhere the switch is not offered.
  const touchId = keys.getByRole('checkbox', { name: /Ask for Touch ID/ })
  if (process.platform === 'darwin') {
    await electron.evaluate(({ systemPreferences }) => {
      globalThis.touch = []
      systemPreferences.canPromptTouchID = () => true
      systemPreferences.promptTouchID = async reason => { globalThis.touch.push(reason); if (globalThis.denyTouch) throw new Error('denied') }
    })
    await keys.reload()
    await touchId.check()
    await waitFor(async () => (await electron.evaluate(() => globalThis.touch)).length === 1, 'Touch ID to turn on')
    await electron.evaluate(() => { globalThis.denyTouch = true })
    await keys.getByRole('button', { name: 'Change Team key', exact: true }).click()
    await keys.getByLabel('Name', { exact: true }).fill('Renamed')
    await keys.getByRole('button', { name: 'Save', exact: true }).click()
    await keys.getByText('Touch ID did not confirm it, so nothing changed.').waitFor()
    await keys.getByRole('button', { name: 'Cancel', exact: true }).click()
    assert.ok(await keys.getByText('Team key', { exact: true }).isVisible())
    await electron.evaluate(() => { globalThis.denyTouch = false })
  } else assert.equal(await touchId.isVisible(), false)

  // The app logs the call, and a daily limit stops the key: the next task says so.
  await keys.getByRole('button', { name: 'Change Team key', exact: true }).click()
  await keys.getByLabel('Daily request limit', { exact: true }).fill('1')
  await keys.getByRole('button', { name: 'Save', exact: true }).click()
  await keys.getByText('Anthropic · ends in ' + secret.slice(-4) + ' · 1 of 1 today', { exact: true }).waitFor()
  const usage = keys.getByRole('table')
  await usage.getByRole('row').filter({ hasText: 'Team key' }).filter({ hasText: agent.id.slice(0, 8) }).filter({ hasText: live ? 'OK' : 'HTTP 401' }).first().waitFor()
  const limited = await owner.request('/api/agents/' + agent.id + '/runs', { prompt: 'Reply with the word hello and nothing else.' }, 201)
  const stopped = await waitFor(async () => {
    const runs = await owner.request('/api/agents/' + agent.id + '/runs')
    const found = (runs.runs ?? runs).find(item => item.id === limited.id)
    return found?.status === 'failed' && found
  }, 'the run over the daily limit', 120_000)
  assert.equal(stopped.error, 'This Anthropic key reached its daily request limit. Raise it in the OpenBorg desktop app: OpenBorg → Key vault.')
  await usage.getByRole('row').filter({ hasText: 'Daily limit reached' }).first().waitFor({ timeout: 10_000 })

  // An OpenAI-compatible key carries its endpoint: here a model fixture on this computer, which only the app reaches.
  const seenKeys = []
  const endpoint = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk }).on('end', () => {
      seenKeys.push(request.headers.authorization)
      openaiFixture(JSON.parse(body), response)
    })
  })
  await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve))
  t.after(() => endpoint.close())
  await keys.getByLabel('Provider', { exact: true }).selectOption('compatible')
  await keys.getByLabel('Name', { exact: true }).fill('Local fixture')
  await keys.getByLabel('Endpoint', { exact: true }).fill('http://127.0.0.1:' + endpoint.address().port + '/v1')
  await keys.getByLabel('Key', { exact: true }).fill('sk-compatible-fixture')
  await keys.getByRole('button', { name: 'Add key', exact: true }).click()
  await keys.getByText(/^OpenAI-compatible · http:\/\/127\.0\.0\.1:\d+\/v1 · ends in ture · 0 today$/).waitFor()

  // Open at login: on Linux an autostart entry in this profile; elsewhere the system's login item, stubbed here.
  if (process.platform !== 'linux') {
    await electron.evaluate(({ app }) => {
      let on = false
      app.getLoginItemSettings = () => ({ openAtLogin: on })
      app.setLoginItemSettings = settings => { on = settings.openAtLogin }
    })
  }
  const loginOn = () => process.platform === 'linux'
    ? readFile(join(profile, 'autostart', 'openborg-desktop.desktop'), 'utf8').then(text => text.includes('--hidden'), () => false)
    : electron.evaluate(({ app }) => app.getLoginItemSettings().openAtLogin)
  await keys.getByRole('checkbox', { name: /Open at login/ }).check()
  await waitFor(loginOn, 'the login item')
  await keys.getByRole('checkbox', { name: /Open at login/ }).uncheck()
  await waitFor(async () => !await loginOn(), 'no login item')

  // While the app keeps the keys, closing every window leaves it running in the tray, and the agents keep their keys.
  await electron.evaluate(({ BrowserWindow }) => { for (const window of BrowserWindow.getAllWindows()) window.close() })
  await waitFor(() => electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length === 0), 'closed windows')
  const compatible = await owner.request('/api/agents', { name: 'Desktop compatible ' + Date.now(), provider: 'compatible', model: 'fixture/model' }, 201)
  await owner.request('/api/agents/' + compatible.id + '/computer', { action: 'start' })
  await waitFor(async () => (await owner.request('/api/agents/' + compatible.id + '/computer')).status === 'running', 'the computer', 120_000)
  const compatibleRun = await owner.request('/api/agents/' + compatible.id + '/runs', { prompt: 'Check the tools.' }, 201)
  const done = await waitFor(async () => {
    const runs = await owner.request('/api/agents/' + compatible.id + '/runs')
    const found = (runs.runs ?? runs).find(item => item.id === compatibleRun.id)
    return ['completed', 'failed'].includes(found?.status) && found
  }, 'the compatible run through the desktop app', 180_000)
  assert.equal(done.status, 'completed', done.error)
  assert.match(done.output, /Compatible tools connected\./)
  assert.equal(seenKeys.length, 3)
  assert.ok(seenKeys.every(key => key === 'Bearer sk-compatible-fixture'), 'The endpoint gets the key from the app')

  // Starting the app again, as from the applications menu, shows the running app and ends the second start.
  const showing = electron.waitForEvent('window')
  const again = spawn(process.env.OPENBORG_TEST_DESKTOP_PATH || requireDesktop('electron'),
    [...(process.env.OPENBORG_TEST_DESKTOP_PATH ? [] : [fileURLToPath(desktop)]), '--user-data-dir=' + profile], { stdio: 'ignore' })
  assert.equal(await new Promise(resolve => again.once('exit', resolve)), 0)
  await (await showing).getByLabel('Server address').waitFor()
  const reopening = electron.waitForEvent('window')
  await electron.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('model-keys').click())
  const keysAgain = await reopening
  await keysAgain.getByRole('button', { name: 'Give the keys back to its .env file', exact: true }).click()
  await keysAgain.getByRole('button', { name: 'Use these keys', exact: true }).waitFor({ timeout: 240_000 })
  const restored = await readFile(envFile, 'utf8')
  assert.ok(restored.split('\n').includes('ANTHROPIC_API_KEY=' + secret), 'The key is back in .env')
  assert.doesNotMatch(restored, /OPENBORG_KEY_MANAGER|OPENBORG_RELAY_TOKEN/)
  assert.ok(restored.split('\n').includes('OPENBORG_COMPATIBLE_API_KEY=sk-compatible-fixture'), 'The compatible key is back in .env')
})

test('the desktop client can watch and take over a Linux computer', { timeout: 120_000 }, async t => {
  const { page } = await openWorkspace(t)
  assert.equal(await page.evaluate(() => typeof window.openborgLauncher), 'undefined')

  // Observe native sockets without proxying away the browser's session and Origin headers.
  await page.evaluate(() => {
    const BrowserSocket = window.WebSocket
    const sockets = new Map()
    window.WebSocket = new Proxy(BrowserSocket, {
      construct(Socket, args) {
        const socket = new Socket(...args)
        sockets.set(new URL(socket.url).pathname.split('/').at(-1), socket)
        return socket
      },
    })
    window.closeTestDesktopSocket = mode => {
      const socket = sockets.get(mode)
      if (socket?.readyState !== BrowserSocket.OPEN) throw new Error('Expected a connected ' + mode + ' socket')
      socket.close(4000)
    }
  })
  await page.getByRole('button', { name: 'Create agent', exact: true }).first().click()
  const agent = page.getByRole('dialog')
  const name = 'Desktop CI ' + Date.now()
  await agent.getByLabel('Name', { exact: true }).fill(name)
  await agent.getByLabel('Model', { exact: true }).locator('option[value="claude-sonnet-4-6"]').waitFor({ state: 'attached' })
  await agent.getByRole('button', { name: 'Create agent', exact: true }).click()
  await page.getByRole('heading', { name, exact: true }).waitFor()
  await page.getByRole('button', { name: 'Start computer' }).click()
  await page.getByLabel('Read-only Linux desktop').locator('canvas').waitFor({ timeout: 60_000 })
  await page.getByText('Watch only', { exact: true }).waitFor()
  await page.locator('.screen-message').waitFor({ state: 'hidden' })
  await page.evaluate(() => window.closeTestDesktopSocket('watch'))
  await page.getByRole('button', { name: 'Reconnect', exact: true }).click()
  await page.locator('.screen-message').waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: 'Take over', exact: true }).click()
  const screen = page.getByLabel('Controllable Linux desktop').locator('canvas')
  await screen.waitFor()
  await page.locator('.screen-message').waitFor({ state: 'hidden' })
  await page.getByText('Keyboard and mouse enabled', { exact: true }).waitFor()
  const terminal = page.getByLabel('Agent terminal')
  const shell = page.getByRole('button', { name: 'Terminal', exact: true })
  await shell.click()
  await terminal.getByText(/borgdesk@/).first().waitFor()
  await page.evaluate(() => window.closeTestDesktopSocket('terminal'))
  await terminal.getByRole('button', { name: 'Reconnect terminal' }).click()
  await terminal.getByText(/borgdesk@/).first().waitFor()
  // The test owns this guest and can focus a known desktop application before sending remote input.
  await page.keyboard.type("printf '%s\\n' 'read -r line' 'printf \"%s\\n\" \"$line\" > /workspace/native-controls.txt' 'sleep 20' > /tmp/openborg-input.sh; nohup xfce4-terminal --disable-server --maximize --title OpenBorgInput --command '/bin/sh /tmp/openborg-input.sh' >/tmp/openborg-input.log 2>&1 &")
  await page.keyboard.press('Enter')
  await page.keyboard.type("timeout 10 xdotool search --sync --onlyvisible --name '^OpenBorgInput$' windowactivate --sync && printf 'WINDOW-%s\\n' READY")
  await page.keyboard.press('Enter')
  await terminal.getByText('WINDOW-READY', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Live desktop', exact: true }).click()
  await screen.waitFor()
  await page.locator('.screen-message').waitFor({ state: 'hidden' })
  await screen.click()
  await page.keyboard.type('desktop-keystrokes-confirmed', { delay: 30 })
  await page.keyboard.press('Enter')
  await shell.click()
  await terminal.getByText(/borgdesk@/).first().waitFor()
  await page.keyboard.type('for n in {1..10}; do test -s /workspace/native-controls.txt && { cat /workspace/native-controls.txt; break; }; sleep 1; done')
  await page.keyboard.press('Enter')
  await terminal.getByText('desktop-keystrokes-confirmed', { exact: true }).waitFor()
  // Delay a poll that read the control lease before the owner released it.
  const heldPoll = Promise.withResolvers()
  const resumePoll = Promise.withResolvers()
  t.after(() => resumePoll.resolve())
  await page.route('**/api/agents/*/computer', async route => {
    if (route.request().method() !== 'GET') return route.continue()
    const response = await route.fetch()
    if (!(await response.json()).ownerControl) return route.fulfill({ response })
    heldPoll.resolve()
    await resumePoll.promise
    await route.fulfill({ response })
  })
  await heldPoll.promise

  const releasing = page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/release'),
  )
  await page.getByRole('button', { name: 'Release control', exact: true }).click()
  assert.equal((await releasing).status(), 204, 'Release desktop control')
  await page.getByText('Watch only', { exact: true }).waitFor()

  const stopRequest = page.waitForRequest(request =>
    request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/computer'),
    { timeout: 10_000 },
  )
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  const requestedStop = await stopRequest
  assert.deepEqual(requestedStop.postDataJSON(), { action: 'stop' })
  const stopped = await requestedStop.response()
  assert.ok(stopped, 'The stop request did not receive an HTTP response')
  const result = await stopped.json()
  assert.equal(stopped.status(), 200, result.error ?? 'Stop the Linux computer')
  assert.equal(result.status, 'stopped')
  const start = page.getByRole('button', { name: 'Start computer', exact: true })
  await start.waitFor()
  const refreshing = page.waitForResponse(response =>
    response.request().method() === 'GET' && new URL(response.url()).pathname.endsWith('/computer'),
  )
  resumePoll.resolve()
  assert.equal((await (await refreshing).json()).ownerControl, true, 'The delayed poll carries the old lease')
  await start.waitFor()
})
