import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { _electron } from 'playwright-core'
import { waitFor } from './owner-client.mjs'

const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url))
const desktop = new URL('../apps/desktop', import.meta.url)
const origin = process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080'

// Starts the desktop app with its own profile.
async function openLauncher(t) {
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
    chromiumSandbox: true,
  })
  return { electron, launcher: await electron.firstWindow() }
}

// Starts the desktop app, connects to the server, and signs in.
async function openWorkspace(t, { withEnvPassword = false } = {}) {
  const { electron, launcher } = await openLauncher(t)
  await launcher.getByLabel('Server address').fill(origin)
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
  const compose = (...args) => execFileSync('docker', ['compose', '-f', 'docker-compose.yml', '-f', 'tests/compose.yml', ...args], {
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
