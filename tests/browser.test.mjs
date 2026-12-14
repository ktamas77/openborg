import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHmac, generateKeyPairSync, randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium, devices, webkit } from 'playwright-core'
import { ownerClient, waitFor } from './owner-client.mjs'

const origin = process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080'
const ownerPassword = process.env.OPENBORG_PASSWORD

// What an agent's computer and its browser look like from the host, for a failure that the phone's page cannot
// explain: whether the computer was replaced, which window has the keyboard, and where the browser is.
function guestState(id) {
  const guest = 'openborg-agent-' + id
  const docker = (...args) => {
    try { return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 }).trim() }
    catch (failure) { return 'unavailable: ' + String(failure.stderr || failure.message).trim().slice(0, 300) }
  }
  const desktop = (...command) => docker('exec', '-u', 'borgdesk', '-e', 'DISPLAY=:1', '-e', 'XAUTHORITY=/tmp/openborg-xauth', guest, ...command)
  return '\nComputer: ' + docker('inspect', '-f',
    '{{.State.Status}}, created {{.Created}}, started {{.State.StartedAt}}, restarts {{.RestartCount}}, image {{.Image}}, created from {{.Config.Image}}', guest)
    + '\nWindow with the keyboard: ' + desktop('xdotool', 'getactivewindow', 'getwindowname')
    + '\nBrowser: ' + desktop('sh', '-c', "printf '{}' | socat -T 2 - UNIX-CONNECT:/tmp/openborg-xdg/browser.sock,shut-down").slice(0, 1200)
    + '\nDesktop programs: ' + desktop('sh', '-c', 'ps -eo etimes=,comm= | grep -E "Xvfb|xfce4|xfwm4|xfdesktop|dbus|chromium$|node$" | tr -s " " | tr "\\n" ";"')
    + '\nComputer log: ' + execFileSync('sh', ['-c', 'docker logs --tail 30 "$1" 2>&1 || true', 'log', guest], { encoding: 'utf8', timeout: 15000 }).replace(/\s+/g, ' ').slice(-1500)
}
const withGuestState = id => failure => {
  failure.message += guestState(id)
  throw failure
}

async function drivePhone(phone, computer, useClipboard = false) {
  await phone.getByRole('button', { name: 'Start computer' }).tap()
  await computer.getByRole('button', { name: 'Take over', exact: true }).tap({ timeout: 60000 })
  await phone.getByLabel('Controllable Linux desktop').locator('canvas').waitFor()
  await phone.locator('.screen-message').waitFor({ state: 'hidden' })
  await computer.getByRole('button', { name: 'Expand desktop' }).tap()
  await computer.getByRole('button', { name: 'Exit expanded view' }).waitFor()
  // A tap on the desktop, as a person makes before typing, puts the keyboard on the browser under it.
  await phone.getByLabel('Controllable Linux desktop').locator('canvas').tap()
  if (useClipboard) {
    // The address reaches the remote Chromium through the desktop clipboard.
    await computer.getByRole('button', { name: 'Clipboard', exact: true }).tap()
    const clipboard = phone.getByRole('dialog', { name: 'Desktop clipboard' })
    const clipboardText = clipboard.getByRole('textbox', { name: 'Clipboard text' })
    const send = clipboard.getByRole('button', { name: 'Send to desktop' })
    await send.and(phone.locator(':enabled')).waitFor()
    assert.equal(await clipboardText.inputValue(), '', 'A new desktop should start with an empty clipboard')
    await clipboardText.fill('http://openborg.test/')
    await send.tap()
    await clipboard.waitFor({ state: 'hidden' })
    await computer.getByRole('button', { name: 'Clipboard', exact: true }).tap()
    await send.and(phone.locator(':enabled')).waitFor()
    assert.equal(await clipboardText.inputValue(), 'http://openborg.test/', 'The dialog should show what the desktop clipboard holds')
    await clipboard.getByRole('button', { name: 'Close' }).tap()
    await computer.getByRole('button', { name: 'Address bar' }).tap()
    await computer.getByRole('button', { name: 'Paste', exact: true }).tap()
  } else {
    await computer.getByRole('button', { name: 'Address bar' }).tap()
    await phone.getByRole('textbox', { name: 'Remote keyboard' }).fill('http://openborg.test/')
    await computer.getByRole('button', { name: 'Send text' }).tap()
  }
  await computer.getByRole('button', { name: 'Enter', exact: true }).tap()
  await computer.getByRole('button', { name: 'Terminal', exact: true }).tap()
  const mobileTerminal = phone.getByLabel('Agent terminal')
  await mobileTerminal.getByText(/borgdesk@/).first().waitFor()
  await mobileTerminal.locator('.xterm-helper-textarea').focus()
  // The remote Chromium navigation can finish after the terminal tab opens.
  const browserState = "state=$(printf '{}' | socat -T 1 - UNIX-CONNECT:/tmp/openborg-xdg/browser.sock,shut-down)"
  // When the page never shows up, the last thing the browser reported goes to the terminal, where the failure below reads it.
  await phone.keyboard.type(`for attempt in {1..40}; do ${browserState}; if [[ "$state" == *"OpenBorg Fixture"* ]]; then printf '%s\\n' "$state"; break; fi; sleep 0.5; done; [[ "$state" == *"OpenBorg Fixture"* ]] || printf 'Not loaded: %s\\n' "$state"`)
  await phone.keyboard.press('Enter')
  await mobileTerminal.getByText(/"title":"OpenBorg Fixture"/).waitFor().catch(async failure => {
    // A Playwright error prints the stack it was made with, so what the terminal showed goes into a new error.
    throw new Error(failure.message + '\nTerminal: ' + (await mobileTerminal.innerText().catch(() => 'unreadable')).replace(/\s+/g, ' ').slice(-700), { cause: failure })
  })
  await computer.getByRole('button', { name: 'Release control' }).tap()
  await computer.getByRole('button', { name: 'Exit expanded view' }).tap()
  await phone.getByRole('button', { name: 'Stop', exact: true }).tap()
  await phone.getByText('Computer is offline').waitFor()
}

// Chromium abandons a page load when the machine's network interfaces change, and Docker adds or removes one whenever
// an agent computer starts or stops. Nothing has reached the page by then, so the load can be repeated. Playwright
// reports it under the error's name, or as a load that Chromium's own error page interrupted.
const networkChanged = /net::ERR_NETWORK_CHANGED|interrupted by another navigation to "chrome-error:/
async function visit(page, url) {
  for (let attempt = 1; ; attempt++) {
    try { return await page.goto(url) }
    catch (failure) {
      if (attempt === 3 || !networkChanged.test(String(failure?.message))) throw failure
    }
  }
}

test('a page load interrupted by a network change is repeated, and any other failure is reported', async () => {
  const page = failures => ({ loads: 0, async goto(url) { if (this.loads++ < failures.length) throw new Error(failures[this.loads - 1] + ' at ' + url) } })
  const interrupted = page(['page.goto: net::ERR_NETWORK_CHANGED', 'page.goto: net::ERR_NETWORK_CHANGED'])
  await visit(interrupted, origin)
  assert.equal(interrupted.loads, 3)
  const offline = page(['page.goto: net::ERR_NETWORK_CHANGED', 'page.goto: net::ERR_NETWORK_CHANGED', 'page.goto: net::ERR_NETWORK_CHANGED'])
  await assert.rejects(visit(offline, origin), /ERR_NETWORK_CHANGED/)
  // A computer that stops a moment before the load makes Chromium show its error page, which Playwright reports this way.
  const errorPage = page(['page.goto: Navigation to "' + origin + '/" is interrupted by another navigation to "chrome-error://chromewebdata/"'])
  await visit(errorPage, origin)
  assert.equal(errorPage.loads, 2)
  const refused = page(['page.goto: net::ERR_CONNECTION_REFUSED'])
  await assert.rejects(visit(refused, origin), /ERR_CONNECTION_REFUSED/)
  assert.equal(refused.loads, 1)
})

async function openSetting(page, name) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  // Settings say where the model keys come from. This installation has them in its .env file.
  await settings.getByText("The model keys come from this installation's .env file.", { exact: true }).waitFor()
  await settings.getByRole('button', { name, exact: true }).click()
}

async function openAgentSetting(page, name) {
  await page.getByRole('button', { name: 'Agent settings', exact: true }).click()
  await page.getByRole('dialog', { name: 'Agent settings', exact: true }).getByRole('button', { name, exact: true }).click()
}

test('the owner can use passkeys, isolated computers, and desktop takeover from a phone', { timeout: 180000 }, async t => {
  assert.ok(ownerPassword, 'Set OPENBORG_PASSWORD to run the browser test')
  const suffix = Date.now()
  const sheetsCredential = 'CI Google Sheets ' + suffix
  const oauthCredential = 'CI Google OAuth ' + suffix
  const openBaoCredential = 'CI OpenBao zone ' + suffix
  const slackCredential = 'Browser approval fixture ' + suffix
  const slackTeam = 'T' + suffix
  const sheetsApproval = 'Browser Sheets fixture ' + suffix
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  await visit(page, origin)

  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
      isUserVerified: true, automaticPresenceSimulation: true,
    },
  })
  // The sign-in page says where the owner password is.
  assert.equal(await page.getByLabel('Owner password').getAttribute('aria-describedby'), 'password-hint')
  assert.equal(await page.locator('#password-hint').innerText(), 'It is OPENBORG_PASSWORD in the .env file where OpenBorg is installed.')
  await page.getByLabel('Owner password').fill(ownerPassword)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await openSetting(page, 'Passkeys')
  const keyLabel = 'CI passkey ' + Date.now()
  await page.getByLabel('Passkey name').fill(keyLabel)
  await page.getByRole('button', { name: 'Add passkey' }).click()
  await page.getByText(keyLabel, { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  // The sidebar says which version the server runs.
  const { version } = await (await fetch(origin + '/health')).json()
  await page.getByText('OpenBorg ' + version, { exact: true }).waitFor()
  // When the server stops answering the workspace says so, and says when it answers again.
  await page.route('**/health', route => route.abort())
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.getByRole('status').getByText('OpenBorg is not answering. Reconnecting…', { exact: true }).waitFor()
  await page.unroute('**/health')
  await page.getByRole('status').getByText('Reconnected', { exact: true }).waitFor({ timeout: 10_000 })
  await page.getByText('Reconnected', { exact: true }).waitFor({ state: 'hidden', timeout: 10_000 })
  await page.locator('.sidebar-account summary').click()
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()

  const credentialRequest = page.waitForRequest(request => new URL(request.url()).pathname === '/api/passkeys/auth/finish')
  await page.getByRole('button', { name: 'Use a passkey' }).click()
  await page.locator('.sidebar-account summary').waitFor()
  const replay = await page.request.post(origin + '/api/passkeys/auth/finish', {
    headers: { origin },
    data: (await credentialRequest).postDataJSON(),
  })
  assert.equal(replay.status(), 401, 'Passkey challenges must be single-use')

  await openSetting(page, 'Passkeys')
  page.once('dialog', dialog => dialog.accept())
  await page.getByText(keyLabel, { exact: true }).locator('..').getByRole('button', { name: 'Remove' }).click()
  await page.getByText(keyLabel, { exact: true }).waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  assert.equal(await page.getByRole('button', { name: 'Sign out', exact: true }).isVisible(), false)
  await page.locator('.sidebar-account summary').click()
  await page.getByRole('button', { name: 'Billing', exact: true }).click()
  await page.getByRole('heading', { name: 'Billing', exact: true }).waitFor()
  await page.getByText('Estimated cost', { exact: true }).first().waitFor()
  const limits = page.getByRole('dialog', { name: 'Billing' })
  await limits.getByText('Spending limits', { exact: true }).click()
  const day = limits.getByLabel(/^Daily limit/)
  await day.fill('25')
  const reloadedLimits = page.waitForResponse(response => response.url().endsWith('/api/billing/limits') && response.request().method() === 'GET')
  await limits.getByRole('button', { name: 'Save limits' }).click()
  assert.equal((await (await reloadedLimits).json()).limits[0].cap, 25_000_000)
  await waitFor(async () => {
    const response = await page.request.get(origin + '/api/billing/limits')
    return response.ok() && (await response.json()).limits[0].cap === 25_000_000
  }, 'saved billing limit')
  await day.fill('')
  await limits.getByRole('button', { name: 'Save limits' }).click()
  await waitFor(async () => {
    const response = await page.request.get(origin + '/api/billing/limits')
    return response.ok() && (await response.json()).limits[0].cap === null
  }, 'disabled billing limit')

  const filters = page.getByRole('form', { name: 'Billing filters' })
  await filters.getByLabel('Model', { exact: true }).fill('no-such-model')
  await filters.getByRole('button', { name: 'Apply' }).click()
  await page.getByText('No model calls in this period.').waitFor()
  await page.getByRole('button', { name: 'Close', exact: true }).click()

  await openSetting(page, 'MCP keys')
  const mcpSettings = page.getByRole('dialog', { name: 'MCP keys' })
  await mcpSettings.getByLabel('Start and stop computers and choose their memory').waitFor()
  await mcpSettings.getByLabel('Pause and resume work').waitFor()
  await mcpSettings.getByLabel('Read routine history').waitFor()
  await mcpSettings.getByRole('button', { name: 'Close', exact: true }).click()

  await page.getByRole('button', { name: 'Automations', exact: true }).click()
  await page.getByRole('dialog', { name: 'Automations', exact: true }).waitFor()
  await page.getByRole('button', { name: 'New automation' }).waitFor()
  await page.getByRole('button', { name: 'Close', exact: true }).click()

  await openSetting(page, 'Desktop app')
  const downloads = page.getByRole('dialog', { name: 'Desktop app', exact: true })
  for (const [label, suffix] of [
    ['macOS · Apple Silicon', 'mac-arm64.dmg'], ['macOS · Intel', 'mac-x64.dmg'],
    ['Windows · 64-bit', 'win-x64.exe'], ['Linux · Debian / Ubuntu', 'linux-amd64.deb'],
  ]) {
    const link = downloads.getByRole('link', { name: label })
    await link.waitFor()
    const href = await link.getAttribute('href')
    assert.ok(href.startsWith('https://github.com/ktamas77/openborg/releases/download/') && href.endsWith(suffix))
  }
  const platforms = await downloads.locator('.platform-icon use').evaluateAll(nodes => nodes.map(node => node.getAttribute('href')))
  assert.deepEqual(platforms, ['apple', 'apple', 'windows', 'linux'].map(name => '/brand/os-icons.svg#' + name))
  assert.equal((await page.request.get(origin + '/brand/os-icons.svg')).status(), 200)
  await downloads.getByRole('link', { name: 'Checksums' }).waitFor()
  await downloads.getByRole('button', { name: 'Close', exact: true }).click()

  await page.getByRole('button', { name: 'Vault', exact: true }).click()
  const vault = page.getByRole('dialog', { name: 'Vault', exact: true })
  await vault.getByRole('button', { name: 'Add credential' }).click()
  await vault.getByLabel('Credential type').selectOption('google_sheets')
  await vault.getByLabel('Name', { exact: true }).fill(sheetsCredential)
  await vault.getByLabel('Spreadsheet IDs and ranges').fill('sheet_fixture|Sheet1!A1:D5')
  await vault.getByRole('button', { name: 'Use refresh token' }).click()
  await vault.getByLabel('OAuth client ID').fill('test-client-id.apps.googleusercontent.com')
  await vault.getByLabel('OAuth client secret').fill('test-client-secret')
  await vault.getByLabel('Refresh token').fill('private-test-refresh-token')
  await vault.getByRole('checkbox', { name: /Allow granted agents/ }).check()
  await vault.getByRole('button', { name: 'Save credential' }).click()
  await vault.getByRole('heading', { name: sheetsCredential, exact: true }).waitFor()
  const records = await page.request.get(origin + '/api/vault')
  assert.doesNotMatch(await records.text(), /private-test-refresh-token/)

  let callback
  let oauthCookie
  await page.route('https://accounts.google.com/o/oauth2/v2/auth?**', async route => {
    const authorization = new URL(route.request().url())
    assert.equal(authorization.searchParams.get('scope'), 'https://www.googleapis.com/auth/spreadsheets.readonly')
    assert.equal(authorization.searchParams.get('access_type'), 'offline')
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256')
    callback = new URL(authorization.searchParams.get('redirect_uri'))
    assert.equal(callback.origin, origin)
    callback.searchParams.set('state', authorization.searchParams.get('state'))
    callback.searchParams.set('code', 'google-code-fixture:' + authorization.searchParams.get('code_challenge'))
    oauthCookie = (await context.cookies()).find(cookie => cookie.name === 'openborg_google')
    assert.equal(oauthCookie.sameSite, 'Lax')
    const withoutCookie = await fetch(callback, { redirect: 'manual' })
    assert.equal(withoutCookie.headers.get('location'), '/?vault=google-failed')
    await route.fulfill({ status: 302, headers: { location: callback.href }, body: '' })
  })
  await vault.getByRole('button', { name: 'Add credential' }).click()
  await vault.getByLabel('Credential type').selectOption('google_sheets')
  await vault.getByLabel('Name', { exact: true }).fill(oauthCredential)
  await vault.getByLabel('Spreadsheet IDs and ranges').fill('sheet_oauth|Sheet1!A1:B5')
  await vault.getByRole('checkbox', { name: /Allow granted agents/ }).check()
  await vault.getByRole('button', { name: 'Connect Google' }).click()
  await vault.getByRole('heading', { name: oauthCredential, exact: true }).waitFor()
  await vault.getByRole('status').filter({ hasText: 'Google account connected' }).waitFor()
  const repeatedCallback = await fetch(callback, {
    redirect: 'manual', headers: { cookie: oauthCookie.name + '=' + oauthCookie.value },
  })
  assert.equal(repeatedCallback.headers.get('location'), '/?vault=google-failed', 'A consumed OAuth callback cannot be replayed')
  const googleRecords = await (await page.request.get(origin + '/api/vault')).text()
  assert.doesNotMatch(googleRecords, /fixture-encrypted-google-refresh-token|fixture-google-oauth-secret/)
  await page.unroute('https://accounts.google.com/o/oauth2/v2/auth?**')
  await vault.getByRole('button', { name: 'Add credential' }).click()
  await vault.getByLabel('Credential type').selectOption('mcp')
  await vault.getByLabel('Server URL').fill('https://unconfigured.example/mcp')
  assert.equal(await vault.getByRole('button', { name: 'Save credential' }).isEnabled(), false)
  await vault.getByRole('button', { name: 'Inspect tools' }).click()
  await vault.getByRole('alert').filter({ hasText: 'OPENBORG_MCP_ENDPOINTS' }).waitFor()
  await vault.getByRole('button', { name: 'Cancel', exact: true }).click()
  await vault.getByRole('button', { name: 'Add credential' }).click()
  await vault.getByLabel('Credential type').selectOption('cloudflare')
  await vault.getByLabel('Name', { exact: true }).fill(openBaoCredential)
  await vault.getByLabel('Zone IDs').fill('1234567890abcdef1234567890abcdef')
  await vault.getByLabel('Secret source', { exact: true }).selectOption('openbao')
  await vault.getByLabel('Secret path', { exact: true }).fill('openborg/cloudflare')
  await vault.getByLabel('Field', { exact: true }).fill('token')
  await vault.getByRole('button', { name: 'Save credential' }).click()
  await vault.getByRole('heading', { name: openBaoCredential, exact: true }).waitFor()
  const vaultRecords = await page.request.get(origin + '/api/vault')
  assert.doesNotMatch(await vaultRecords.text(), /openborg\/cloudflare|test-openbao-token-never-used/)
  await vault.getByRole('button', { name: 'Close', exact: true }).click()

  const agents = page.getByRole('navigation', { name: 'Agents' })
  async function boot(name) {
    await page.getByRole('button', { name: 'Create agent', exact: true }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Name', { exact: true }).fill(name)
    await dialog.getByLabel('Model', { exact: true }).locator('option[value="claude-sonnet-4-6"]').waitFor({ state: 'attached' })
    await dialog.getByRole('button', { name: 'Create agent', exact: true }).click()
    await page.getByRole('heading', { name, exact: true }).waitFor()
    await page.getByRole('button', { name: 'Start computer' }).click()
    const canvas = page.getByLabel('Read-only Linux desktop').locator('canvas')
    await canvas.waitFor({ timeout: 60000 })
    await page.locator('.screen-message').waitFor({ state: 'hidden' })
    assert.equal(await canvas.evaluate(element => element.width), 1280)
    await page.getByText('Watch only', { exact: true }).waitFor()
  }
  async function terminal(command, expected) {
    await page.getByRole('button', { name: 'Terminal', exact: true }).click()
    const terminal = page.getByLabel('Agent terminal')
    await terminal.getByText(/borgdesk@/).first().waitFor()
    await page.keyboard.type(command)
    await page.keyboard.press('Enter')
    await terminal.getByText(expected, { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Release control' }).click()
    await page.getByText('Watch only', { exact: true }).waitFor()
  }

  const originalFirst = 'Browser check A ' + suffix
  const manualFirst = 'Renamed Browser A ' + suffix
  const first = 'Proposed Browser A ' + suffix
  const second = 'Browser check B ' + suffix
  const clicks = []
  page.on('websocket', socket => {
    if (!socket.url().endsWith('/pointer')) return
    socket.on('framereceived', ({ payload }) => {
      const coordinates = JSON.parse(payload.toString())
      if (coordinates) clicks.push(coordinates)
    })
  })
  await boot(originalFirst)
  const controls = page.getByRole('group', { name: 'Computer controls' })
  const status = await controls.getByRole('status').boundingBox()
  const stop = await controls.getByRole('button', { name: 'Stop', exact: true }).boundingBox()
  assert.ok(status.x > stop.x, 'Computer status should be the rightmost header control')
  assert.equal(await page.getByRole('button', { name: 'Slack', exact: true }).isVisible(), false)
  const desktopConversation = page.getByRole('region', { name: 'Conversation' })
  await desktopConversation.getByRole('button', { name: 'Pause work', exact: true }).click()
  await desktopConversation.getByRole('button', { name: 'Resume work', exact: true }).waitFor()
  await page.getByLabel('Read-only Linux desktop').locator('canvas').waitFor()
  await desktopConversation.getByRole('button', { name: 'Resume work', exact: true }).click()
  await desktopConversation.getByRole('button', { name: 'Pause work', exact: true }).waitFor()

  const originalAgents = await (await page.request.get(origin + '/api/agents')).json()
  const originalId = originalAgents.find(agent => agent.name === originalFirst).id
  await page.getByRole('button', { name: 'Rename agent', exact: true }).click()
  const rename = page.getByRole('dialog', { name: 'Rename agent' })
  await rename.getByLabel('Name', { exact: true }).fill(manualFirst)
  await rename.getByRole('button', { name: 'Save name' }).click()
  await page.getByRole('heading', { name: manualFirst, exact: true }).waitFor()
  const renamedAgents = await (await page.request.get(origin + '/api/agents')).json()
  assert.equal(renamedAgents.find(agent => agent.name === manualFirst).id, originalId)
  assert.equal((await page.request.post(origin + '/api/agents/' + originalId + '/name', {
    data: { name: '  ' }, headers: { origin },
  })).status(), 400)
  await page.getByRole('textbox', { name: 'Message ' + manualFirst }).fill('Propose agent name ' + first + '.')
  await page.getByRole('button', { name: 'Send task' }).click()
  const proposal = page.getByRole('group', { name: 'Proposed agent name' })
  await proposal.getByText(first, { exact: true }).waitFor()
  assert.equal(await page.getByRole('heading', { name: manualFirst, exact: true }).count(), 1)
  await proposal.getByRole('button', { name: 'Allow once' }).click()
  await page.getByRole('heading', { name: first, exact: true }).waitFor()
  await page.getByText('The owner can review it in the OpenBorg conversation.', { exact: false }).waitFor()
  const composer = page.getByRole('textbox', { name: 'Message ' + first })
  await composer.fill('Draft')
  await composer.press('Alt+Enter')
  assert.equal(await composer.inputValue(), 'Draft\n')
  await composer.fill('Show the agent pointer fixture.')
  const sendTask = page.getByRole('button', { name: 'Send task', exact: true })
  await waitFor(async () => await sendTask.count() && await sendTask.isEnabled(), 'composer ready after rename')
  await composer.press('Enter')
  const agentPointer = page.locator('.agent-pointer')
  await agentPointer.waitFor()
  await waitFor(() => clicks.length === 2, 'two agent click positions')
  assert.ok(clicks[0].x > 500 && clicks[0].x < 800 && clicks[0].y > 70 && clicks[0].y < 220, 'Browser click should land on the rendered heading')
  assert.deepEqual(clicks[1], { x: 170, y: 210 })
  await desktopConversation.getByText('Agent clicks completed.', { exact: true }).waitFor()
  await agentPointer.waitFor({ state: 'hidden' })
  await composer.fill('Show the formatted reply fixture.')
  await page.getByRole('button', { name: 'Send task', exact: true }).click()
  const formatted = page.locator('.run').filter({ hasText: 'Show the formatted reply fixture.' })
  await formatted.getByText('completed', { exact: true }).waitFor()
  await formatted.getByText('Looking up the sample listings.', { exact: true }).waitFor()
  await formatted.getByRole('heading', { name: 'Sample listings', exact: true }).waitFor()
  const table = formatted.getByRole('table')
  await table.getByRole('columnheader', { name: 'Price', exact: true }).waitFor()
  assert.equal(await table.locator('strong').textContent(), '320,000 Ft')
  assert.equal(await formatted.getByRole('link', { name: 'the source' }).getAttribute('href'), 'https://example.com/listings')
  assert.equal(await formatted.getByRole('link', { name: 'Blocked link' }).count(), 0)
  assert.equal(await formatted.locator('img').count(), 0)
  const history = desktopConversation.locator('.history')
  await waitFor(() => history.evaluate(pane => pane.scrollHeight - pane.clientHeight - pane.scrollTop < 2), 'conversation scroll to end')
  await history.evaluate(pane => {
    pane.scrollTop = 0
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  const background = await page.request.post(origin + '/api/agents/' + originalId + '/runs', {
    headers: { origin }, data: { prompt: 'Run the split provider key fixture.' },
  })
  assert.equal(background.status(), 201)
  await desktopConversation.getByText('Before [redacted] after.', { exact: true }).waitFor()
  assert.ok(await history.evaluate(pane => pane.scrollTop < 2), 'An incoming reply should preserve the reading position')
  const ownerPost = (path, data) => page.request.post(origin + path, { data, headers: { origin } })
  const agentsList = await (await page.request.get(origin + '/api/agents')).json()
  const firstId = agentsList.find(agent => agent.name === first).id
  assert.equal(firstId, originalId)
  const slackResponse = await ownerPost('/api/vault', {
    name: slackCredential, kind: 'slack_bot',
    slack: { token: 'xoxb-browser-workspace-' + suffix, channels: ['C0123456789'], messages: true },
  })
  assert.equal(slackResponse.status(), 201)
  const slack = await slackResponse.json()
  await page.getByRole('button', { name: 'Vault', exact: true }).click()
  await vault.getByRole('listitem').filter({ hasText: slackCredential })
    .getByRole('button', { name: 'Test connection', exact: true }).click()
  await vault.getByText(slackCredential + ' authenticated.', { exact: true }).waitFor()
  await vault.getByRole('button', { name: 'Close', exact: true }).click()
  assert.equal((await ownerPost('/api/vault/' + slack.id + '/grants', { agent: firstId, allow: true })).status(), 200)
  await openSetting(page, 'Slack workspaces')
  const workspaceSettings = page.getByRole('dialog', { name: 'Slack workspaces' })
  const workspaceName = 'QA Slack workspace ' + suffix
  const workspaceSecret = 'openborg-browser-workspace-signing-key'
  await workspaceSettings.getByLabel('Workspace name').fill(workspaceName)
  await workspaceSettings.getByLabel('Bot credential').selectOption(slack.id)
  await workspaceSettings.getByLabel('Slack signing secret').fill(workspaceSecret)
  await workspaceSettings.getByRole('button', { name: 'Add workspace' }).click()
  const eventUrl = workspaceSettings.locator('section').filter({ hasText: workspaceName }).getByLabel('Slack Events URL')
  await eventUrl.waitFor()
  const slackEventsUrl = await eventUrl.inputValue()
  assert.match(slackEventsUrl, /\/api\/slack\/events\/[0-9a-f-]{36}$/)
  await workspaceSettings.getByRole('button', { name: 'Close', exact: true }).click()
  await openAgentSetting(page, 'Slack')
  const slackSettings = page.getByRole('dialog', { name: 'Slack channel' })
  await slackSettings.getByLabel('Slack workspace').selectOption(slack.id)
  await slackSettings.getByLabel('Slack channel ID').selectOption('C0123456789')
  await slackSettings.getByLabel('Allowed Slack member IDs').fill('U0123456789')
  await slackSettings.getByRole('button', { name: 'Save channel' }).click()
  await slackSettings.waitFor({ state: 'hidden' })

  const event = JSON.stringify({
    type: 'event_callback', event_id: 'EvWEB' + suffix, team_id: slackTeam,
    event: { type: 'app_mention', channel: 'C0123456789', ts: '1795950000.000001',
      user: 'U0123456789', text: '<@U9999999999> Slack first fixture' },
  })
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = createHmac('sha256', workspaceSecret).update('v0:' + timestamp + ':' + event).digest('hex')
  assert.equal((await page.request.post(slackEventsUrl, { data: event, headers: {
    'content-type': 'application/json', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': 'v0=' + signature,
  } })).status(), 200)
  const thread = page.locator('.run').filter({ hasText: 'Slack first fixture' })
  await thread.getByText('Slack reply · sent', { exact: true }).waitFor()
  const retryFile = 'reviewed-share.txt'
  assert.equal((await ownerPost('/api/agents/' + firstId + '/files', {
    name: retryFile, data: Buffer.from('Reviewed workspace file').toString('base64'),
  })).status(), 201)
  const sharePath = '**/api/agents/' + firstId + '/runs/*/slack-file'
  const attempts = []
  await page.route(sharePath, async route => {
    const payload = route.request().postDataJSON()
    if (!payload.digest) return route.continue()
    attempts.push(payload)
    return route.fulfill({ json: { status: attempts.length === 1 ? 'failed' : 'uncertain' } })
  })
  await thread.getByRole('button', { name: 'Share file in Slack' }).click()
  const share = page.getByRole('dialog', { name: 'Share a file in Slack' })
  await share.getByLabel('Workspace file').selectOption(retryFile)
  await share.getByRole('button', { name: 'Review file' }).click()
  await share.getByRole('button', { name: 'Share file', exact: true }).click()
  const retry = share.getByRole('button', { name: 'Retry share', exact: true })
  await retry.click()
  await share.getByText('Slack did not confirm sharing. Check this thread for the file.', { exact: true }).waitFor()
  assert.equal(await retry.count(), 0)
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0].name, retryFile)
  assert.deepEqual(attempts[1], attempts[0])
  await share.getByRole('button', { name: 'Close', exact: true }).click()
  await page.unroute(sharePath)
  await openAgentSetting(page, 'Slack')
  await slackSettings.getByRole('button', { name: 'Disconnect' }).click()
  await slackSettings.waitFor({ state: 'hidden' })
  const workspaceId = new URL(slackEventsUrl).pathname.split('/').at(-1)
  assert.equal((await ownerPost('/api/settings/slack/' + workspaceId + '/disconnect', {})).status(), 204)
  await page.getByRole('textbox', { name: 'Message ' + first }).fill('Propose a Slack message using ' + slack.id + '.')
  await page.getByRole('button', { name: 'Send task' }).click()
  const approval = page.locator('.approval')
  await approval.getByText('OpenBorg approved message', { exact: true }).waitFor()
  await approval.getByText(slackCredential + ' · C0123456789', { exact: true }).waitFor()
  await approval.getByRole('button', { name: 'Deny', exact: true }).click()
  await approval.getByText('Denied', { exact: true }).waitFor()
  await page.getByText('The owner denied this Slack message.', { exact: true }).waitFor()
  await page.getByRole('textbox', { name: 'Message ' + first }).fill('Propose an unconfirmed Slack message using ' + slack.id + '.')
  await page.getByRole('button', { name: 'Send task' }).click()
  const unconfirmed = page.locator('.run').filter({ hasText: 'OpenBorg unconfirmed message' })
  await unconfirmed.getByRole('button', { name: 'Allow once', exact: true }).click()
  await unconfirmed.getByText('Needs review', { exact: true }).waitFor()
  await unconfirmed.getByRole('button', { name: 'Mark reviewed', exact: true }).click()
  await unconfirmed.getByText('Reviewed', { exact: true }).waitFor()
  const sheetsResponse = await ownerPost('/api/vault', {
    name: sheetsApproval, kind: 'google_sheets',
    google: {
      resources: ['sheet_workflow|Report!A1:B2'], allowWrites: true, allowModelProcessing: true,
      clientId: 'fixture-oauth-client.apps.googleusercontent.com', clientSecret: 'fixture-google-oauth-secret',
      refreshToken: 'sheet-update-fixture-token',
    },
  })
  assert.equal(sheetsResponse.status(), 201)
  const sheets = await sheetsResponse.json()
  assert.equal((await ownerPost('/api/vault/' + sheets.id + '/grants', { agent: firstId, allow: true })).status(), 200)
  await page.getByRole('textbox', { name: 'Message ' + first }).fill('Propose a Sheet update using ' + sheets.id + '.')
  await page.getByRole('button', { name: 'Send task' }).click()
  const sheetPreview = page.getByRole('group', { name: 'Google Sheets update' })
  await sheetPreview.getByText(sheetsApproval + ' · sheet_workflow|Report!A1:B2', { exact: true }).waitFor()
  await sheetPreview.getByText('["Total",5]', { exact: true }).waitFor()
  await sheetPreview.getByRole('button', { name: 'Allow once', exact: true }).click()
  await sheetPreview.getByText('Updated', { exact: true }).waitFor()
  await page.getByText('Google Sheets confirmed the update.', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Files', exact: true }).click()
  const files = page.getByRole('dialog', { name: 'Workspace files' })
  await files.getByLabel('File to upload').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Browser file fixture') })
  await files.getByRole('button', { name: 'Upload file' }).click()
  const downloadStarted = page.waitForEvent('download')
  await files.getByRole('link', { name: 'Download notes.txt' }).click()
  assert.equal((await downloadStarted).suggestedFilename(), 'notes.txt')
  await files.getByRole('button', { name: 'Close', exact: true }).click()
  const retainedFrame = page.locator('.desktop-handoff')
  async function switchDesktop(button, endpoint, label) {
    await page.route('**/agents/*/' + endpoint, async route => {
      const response = await route.fetch()
      try {
        await retainedFrame.waitFor({ timeout: 2000 })
        assert.ok(await retainedFrame.evaluate(canvas =>
          canvas.getContext('2d').getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data[3]
        ), 'The last visible frame should remain while changing input mode')
      } finally { await route.fulfill({ response }) }
    }, { times: 1 })
    await page.getByRole('button', { name: button, exact: true }).click()
    await page.getByLabel(label).locator('canvas').waitFor()
    await retainedFrame.waitFor({ state: 'hidden' })
    await page.locator('.screen-message').waitFor({ state: 'hidden' })
  }
  await switchDesktop('Take over', 'takeover', 'Controllable Linux desktop')
  assert.equal(await agentPointer.isVisible(), false, 'Owner takeover must hide the agent pointer')
  await switchDesktop('Release control', 'release', 'Read-only Linux desktop')
  await page.getByRole('button', { name: 'Take over', exact: true }).click()
  await page.getByText('Keyboard and mouse enabled', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Emergency stop', exact: true }).click()
  await page.getByRole('button', { name: 'Resume agent', exact: true }).waitFor()
  await page.getByLabel('Controllable Linux desktop').waitFor({ state: 'hidden' })
  await page.reload()
  await agents.getByRole('button', { name: new RegExp(first) }).click()
  await page.getByRole('button', { name: 'Resume agent', exact: true }).waitFor()
  await page.getByRole('button', { name: 'Resume agent', exact: true }).click()
  await page.getByRole('button', { name: 'Start computer', exact: true }).click()
  await page.getByLabel('Read-only Linux desktop').locator('canvas').waitFor({ timeout: 60000 })

  await terminal('printf "this belongs to agent A\\n" > /workspace/isolation-check.txt && cat /workspace/isolation-check.txt', 'this belongs to agent A')
  await boot(second)
  await page.getByRole('button', { name: /^Change key and model / }).click()
  const model = page.getByRole('dialog', { name: 'Agent key and model' })
  await model.getByText("The model keys come from this installation's .env file.", { exact: true }).waitFor()
  await model.getByText('To keep them in the OpenBorg desktop app instead, choose Use these keys in the Key vault of the app.', { exact: true }).waitFor()
  await model.getByLabel('Provider', { exact: true }).selectOption('openai')
  const modelPicker = model.getByLabel('Model', { exact: true })
  assert.ok((await modelPicker.boundingBox()).height >= 39)
  assert.equal(await modelPicker.evaluate(select => getComputedStyle(select).appearance), 'none')
  const refresh = model.getByRole('button', { name: 'Refresh model list' })
  await modelPicker.locator('option[value="gpt-6.2-sol"]').waitFor({ state: 'attached' })
  assert.equal(await modelPicker.locator('option[value="gpt-6.2-realtime"]').count(), 0)
  await refresh.click()
  await modelPicker.locator('option[value="gpt-6.3-fixture"]').waitFor({ state: 'attached' })
  await modelPicker.selectOption('gpt-6.3-fixture')
  await model.getByRole('button', { name: 'Save model' }).click()
  await page.getByText('gpt-6.3-fixture', { exact: true }).waitFor()
  // Under the agent's name: the key its model calls use, and the model.
  await page.getByRole('button', { name: 'Change key and model (OpenAI key from .env, gpt-6.3-fixture)', exact: true }).waitFor()
  // With keys in .env there is one per provider, so the dialog offers no key list.
  assert.equal(await model.getByLabel('Key', { exact: true }).count(), 0)
  await page.getByRole('button', { name: /^Change key and model / }).click()
  await model.getByLabel('Provider', { exact: true }).selectOption('openrouter')
  const autoRouter = modelPicker.locator('option[value="openrouter/auto"]').filter({ hasText: /^OpenRouter Auto$/ })
  await autoRouter.waitFor({ state: 'attached' })
  assert.equal(await autoRouter.textContent(), 'OpenRouter Auto')
  await modelPicker.selectOption('openrouter/auto')
  await model.getByRole('button', { name: 'Save model' }).click()
  await page.getByText('openrouter/auto', { exact: true }).waitFor()
  await terminal('if test -e /workspace/isolation-check.txt; then echo shared; else echo isolated; fi', 'isolated')
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await page.getByText('Computer is offline').waitFor()

  await agents.getByRole('button', { name: new RegExp(first) }).click()
  await page.getByText('Watch only', { exact: true }).waitFor()
  await terminal('cat /workspace/isolation-check.txt', 'this belongs to agent A')
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await page.getByText('Computer is offline').waitFor()

  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    storageState: await context.storageState(),
  })
  const phone = await mobile.newPage()
  await visit(phone, origin)
  const menu = phone.getByRole('button', { name: 'Menu', exact: true })
  assert.equal(await phone.getByRole('navigation', { name: 'Agents', exact: true }).isVisible(), false)
  await menu.tap()
  await phone.getByRole('navigation', { name: 'Agents', exact: true }).getByRole('button', { name: new RegExp(first) }).tap()
  await menu.waitFor()
  const computer = phone.getByRole('region', { name: 'Agent computer' })
  const conversation = phone.getByRole('region', { name: 'Conversation' })
  await conversation.getByText('Google Sheets confirmed the update.', { exact: true }).waitFor()
  const phoneTable = conversation.getByRole('region', { name: 'Response table' })
  await phoneTable.getByRole('cell', { name: '320,000 Ft', exact: true }).waitFor()
  assert.ok(await phoneTable.evaluate(node => node.clientWidth <= node.closest('.message').clientWidth))
  const layout = await phone.evaluate(() => ({
    desktop: document.querySelector('.desktop').getBoundingClientRect().top,
    conversation: document.querySelector('.conversation').getBoundingClientRect().top,
    scroll: window.scrollY,
  }))
  assert.ok(layout.desktop < layout.conversation, 'The computer should come first on phones')
  assert.equal(layout.scroll, 0, 'Loading conversation history should keep the phone workspace at the top')
  await drivePhone(phone, computer, true).catch(withGuestState(firstId))
  await mobile.close()
})


test('WebKit phone viewport can watch, take over, and use the live Linux computer', { timeout: 120000 }, async t => {
  const { login, request } = ownerClient(origin)
  await login()
  const name = 'WebKit phone ' + Date.now()
  const agent = await request('/api/agents', { name }, 201)
  const browser = await webkit.launch()
  t.after(() => browser.close())
  const phone = await browser.newPage(devices['iPhone 13'])
  await visit(phone, origin)
  const password = phone.getByLabel('Owner password')
  assert.ok(await password.evaluate(node => parseFloat(getComputedStyle(node).fontSize) >= 16),
    'Safari should leave the page scale unchanged when the password field receives focus')
  await password.fill(ownerPassword)
  await phone.getByRole('button', { name: 'Sign in', exact: true }).tap()
  const menu = phone.getByRole('button', { name: 'Menu', exact: true })
  assert.equal(await phone.getByRole('navigation', { name: 'Agents', exact: true }).isVisible(), false)
  await menu.tap()
  await phone.getByRole('navigation', { name: 'Agents', exact: true }).getByRole('button', { name: new RegExp(name) }).tap()
  await menu.waitFor()
  const computer = phone.getByRole('region', { name: 'Agent computer' })
  await computer.getByRole('button', { name: 'Activity', exact: true }).tap()
  await computer.getByRole('region', { name: 'Agent activity' }).getByText('No routines for this agent.').waitFor()
  await computer.getByRole('button', { name: 'Live desktop', exact: true }).tap()
  await drivePhone(phone, computer).catch(withGuestState(agent.id))
})

test('the owner can download agent state and global settings from the workspace', { timeout: 60000 }, async t => {
  const owner = ownerClient(origin)
  await owner.login()
  const agent = await owner.request('/api/agents', { name: 'Browser export fixture ' + Date.now() }, 201)
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await visit(page, origin)
  await page.getByLabel('Owner password').fill(ownerPassword)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('navigation', { name: 'Agents' }).getByRole('button', { name: new RegExp(agent.name) }).click()
  await openAgentSetting(page, 'Export')
  const agentDialog = page.getByRole('dialog', { name: 'Export agent' })
  const agentDownload = page.waitForEvent('download')
  await agentDialog.getByRole('button', { name: 'Download .tar.gz' }).click()
  const archive = await agentDownload
  assert.equal(archive.suggestedFilename(), 'openborg-agent-' + agent.id + '.tar.gz')
  assert.equal(await archive.failure(), null)
  await agentDialog.getByRole('button', { name: 'Close' }).click()

  await openSetting(page, 'Export settings')
  const settings = page.getByRole('dialog', { name: 'Export settings' })
  const settingsDownload = page.waitForEvent('download')
  await settings.getByRole('button', { name: 'Download .tar.gz' }).click()
  const dump = await settingsDownload
  assert.equal(dump.suggestedFilename(), 'openborg-settings.tar.gz')
  assert.equal(await dump.failure(), null)
})


test('the agent Activity tab shows only its own routines and linked pull requests', { timeout: 120000 }, async t => {
  assert.ok(ownerPassword, 'Set OPENBORG_PASSWORD to run the browser test')
  const { login, request } = ownerClient(origin)
  await login()
  const suffix = Date.now()
  const first = await request('/api/agents', { name: 'Activity A ' + suffix }, 201)
  const second = await request('/api/agents', { name: 'Activity B ' + suffix }, 201)
  t.after(async () => {
    await request('/api/agents/' + first.id + '/halt', {})
    await request('/api/agents/' + second.id + '/halt', {})
  })
  const hour = (new Date().getUTCHours() + 2) % 24
  const routine = 'Daily activity ' + suffix
  const other = 'Other routine ' + suffix
  const when = new Date(Date.now() + 86400000).toISOString()
  const { id: otherId } = await request('/api/automations', {
    agent: second.id, kind: 'once', when, name: other, prompt: 'Report the time',
  }, 201)

  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ ...devices['Pixel 7'] })
  await visit(page, origin)
  await page.getByLabel('Owner password').fill(ownerPassword)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const agents = page.getByRole('navigation', { name: 'Agents' })
  const menu = page.getByRole('button', { name: 'Menu', exact: true })
  async function selectAgent(name) {
    await menu.tap()
    await agents.getByRole('button', { name, exact: true }).tap()
    await menu.waitFor()
  }
  await selectAgent(first.name)
  const activity = page.getByRole('button', { name: 'Activity', exact: true })
  await activity.click()
  const panel = page.getByRole('region', { name: 'Agent activity' })
  await panel.getByText('No routines for this agent.', { exact: true }).waitFor()

  await panel.getByRole('button', { name: 'Manage routines' }).click()
  const editor = page.getByRole('dialog', { name: 'Automations' })
  await editor.getByRole('button', { name: 'New automation' }).click()
  await editor.getByLabel('Name', { exact: true }).fill(routine)
  await editor.getByLabel('Task', { exact: true }).fill('Report the time')
  await editor.getByLabel('Trigger').selectOption('daily')
  await editor.getByLabel('Time', { exact: true }).fill(String(hour).padStart(2, '0') + ':35')
  await editor.getByLabel('Time zone', { exact: true }).fill('UTC')
  await editor.getByRole('button', { name: 'Save automation' }).click()
  await editor.getByText(routine, { exact: true }).waitFor()
  await editor.getByRole('button', { name: 'Close', exact: true }).click()
  const item = panel.getByRole('listitem').filter({ hasText: routine })
  await item.getByRole('button', { name: 'Pause', exact: true }).click()
  await item.getByText('Paused', { exact: true }).waitFor()
  await item.getByRole('button', { name: 'Resume', exact: true }).click()
  await item.getByText(/^Next run /).waitFor()

  const own = await request('/api/automations?agent=' + first.id)
  assert.deepEqual(own.automations.map(item => [item.agent_id, item.cron, item.paused]), [[first.id, '35 ' + hour + ' * * *', false]])
  assert.equal((await request('/api/agents/' + first.id + '/computer')).status, 'stopped')
  await request('/api/automations/' + otherId + '/run', {})
  await selectAgent(second.name)
  await activity.click()
  await panel.getByText(other, { exact: true }).first().waitFor()
  await panel.getByRole('region', { name: 'Recent runs' }).getByText(other, { exact: true }).waitFor()
  assert.equal(await panel.getByText(routine, { exact: true }).count(), 0)
  const otherHistory = await request('/api/automations?agent=' + second.id)
  assert.deepEqual(otherHistory.history.map(item => item.agent_id), [second.id])
  assert.deepEqual((await request('/api/automations?agent=' + first.id)).history, [])

  await selectAgent(first.name)
  await page.getByRole('button', { name: 'Start computer', exact: true }).click()
  await page.getByRole('textbox', { name: 'Message ' + first.name }).fill('Propose a background routine.')
  await page.getByRole('button', { name: 'Send task', exact: true }).click({ timeout: 60000 })
  const proposal = page.getByRole('group', { name: 'Proposed routine' })
  await proposal.getByText('Read the workspace report.', { exact: true }).waitFor()
  await proposal.getByText('Recurring · 30 4 * * * · UTC · Default', { exact: true }).waitFor()
  const [run] = await request('/api/agents/' + first.id + '/runs')
  assert.equal((await request('/api/automations?agent=' + first.id)).automations.length, 1)
  await request('/api/agents/' + second.id + '/runs/' + run.id + '/routine', { decision: 'allowed' }, 409)
  await proposal.getByRole('button', { name: 'Enable routine', exact: true }).click()
  await proposal.getByText('Approved', { exact: true }).waitFor()
  await request('/api/agents/' + first.id + '/runs/' + run.id + '/routine', { decision: 'allowed' }, 409)
  await activity.click()
  await panel.getByText('Proposed morning review', { exact: true }).waitFor()
  const approved = (await request('/api/automations?agent=' + first.id)).automations
    .filter(item => item.name === 'Proposed morning review')
  assert.deepEqual(approved.map(item => [item.agent_id, item.cron]), [[first.id, '30 4 * * *']])

  const github = await request('/api/vault', {
    name: 'Activity GitHub ' + suffix, kind: 'github_app', connection: {
      clientId: 'fixture', installationId: '9876', repositories: ['example/openborg-fixture'],
      privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }),
    },
  }, 201)
  const credentialPath = '/api/vault/' + github.id
  t.after(async () => { await request(credentialPath + '/revoke', {}) })
  await request(credentialPath + '/grants', { agent: first.id, allow: true })
  await page.getByRole('textbox', { name: 'Message ' + first.name }).fill('Track example/openborg-fixture #42 with ' + github.id + '.')
  await page.getByRole('button', { name: 'Send task', exact: true }).click()
  const pulls = panel.getByRole('region', { name: 'GitHub pull requests' })
  const link = pulls.getByRole('link', { name: 'Tidy agent routines' })
  await link.waitFor()
  assert.equal(await link.getAttribute('href'), 'https://github.com/example/openborg-fixture/pull/42')
  await pulls.getByText('Open', { exact: true }).waitFor()
  const pullList = '/api/agents/' + first.id + '/pull-requests'
  const [pull] = await request(pullList)
  assert.equal(pull.status, 'open')
  assert.deepEqual(await request('/api/agents/' + second.id + '/pull-requests'), [])
  await request('/api/agents/' + second.id + '/pull-requests/' + pull.id + '/refresh', {}, 404)
  await pulls.getByRole('button', { name: 'Refresh status' }).click()
  await pulls.getByText('Merged', { exact: true }).waitFor()
  assert.equal((await request(pullList))[0].status, 'merged')
  await request(credentialPath + '/grants', { agent: first.id, allow: false })
  await request(pullList + '/' + pull.id + '/refresh', {}, 422)
})

test('chat can reschedule an agent’s routine without replacing it', { timeout: 150000 }, async t => {
  const { login, request } = ownerClient(origin)
  await login()
  const suffix = Date.now()
  const agent = await request('/api/agents', { name: 'Routine editor ' + suffix }, 201)
  const other = await request('/api/agents', { name: 'Other editor ' + suffix }, 201)
  const oldName = 'Team digest ' + suffix
  const newName = 'Weekend digest ' + suffix
  const outside = 'Private digest ' + suffix
  const scheduled = { kind: 'cron', cron: '1 1 * * *', condition: 'previous_completed', prompt: 'Summarize the report.' }
  const routine = await request('/api/automations', { ...scheduled, agent: agent.id, name: oldName }, 201)
  await request('/api/automations', { ...scheduled, agent: other.id, name: outside }, 201)
  const base = '/api/agents/' + agent.id
  const routines = '/api/automations?agent=' + agent.id
  t.after(() => request(base + '/halt', {}))

  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await visit(page, origin)
  await page.getByLabel('Owner password').fill(ownerPassword)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('navigation', { name: 'Agents' }).getByRole('button', { name: agent.name }).click()
  await page.getByRole('button', { name: 'Start computer', exact: true }).click()
  const promptBox = page.getByRole('textbox', { name: 'Message ' + agent.name })

  async function send(prompt) {
    await promptBox.fill(prompt)
    await page.getByRole('button', { name: 'Send task', exact: true }).click({ timeout: 60000 })
    return page.locator('.run').filter({ has: page.getByText(prompt, { exact: true }) })
  }
  async function approve(prompt, preview) {
    const run = await send(prompt)
    const card = run.getByRole('group', { name: 'Proposed routine change' })
    await card.getByText(preview, { exact: typeof preview === 'string' }).waitFor()
    await card.getByRole('button', { name: 'Apply change', exact: true }).click()
    await card.getByText('Approved', { exact: true }).waitFor()
  }

  const inaccessible = await send('Please move "' + outside + '" to weekdays at 9 AM New York time.')
  await inaccessible.getByText('I could not find that routine.', { exact: true }).waitFor()
  assert.equal(await inaccessible.getByRole('group', { name: 'Proposed routine change' }).count(), 0)

  const weekdayPrompt = 'Please move "' + oldName + '" to weekdays at 9 AM New York time.'
  const pending = (await send(weekdayPrompt)).getByRole('group', { name: 'Proposed routine change' })
  await pending.getByText('Weekdays · 09:00 · America/New_York', { exact: true }).waitFor()
  const [before] = (await request(routines)).automations
  assert.equal(before.cron, scheduled.cron)
  await pending.getByRole('button', { name: 'Apply change', exact: true }).click()
  await pending.getByText('Approved', { exact: true }).waitFor()
  const [weekday] = (await request(routines)).automations
  assert.deepEqual([weekday.id, weekday.cron, weekday.timezone, weekday.condition],
    [routine.id, '0 9 * * 1-5', 'America/New_York', 'previous_completed'])

  await approve('Please move "' + oldName + '" to weekends at 10:30 AM New York time, and call it "' + newName + '".',
    'Weekends · 10:30 · America/New_York')
  const [weekend] = (await request(routines)).automations
  assert.deepEqual([weekend.id, weekend.name, weekend.cron], [routine.id, newName, '30 10 * * 0,6'])

  await approve('Please pause "' + newName + '" for me.', 'Pause routine')
  assert.equal((await request(routines)).automations[0].paused, true)
  await approve('Please resume "' + newName + '" for me.', 'Resume routine')
  assert.equal((await request(routines)).automations[0].paused, false)

  const oneTime = 'Please make "' + newName + '" run just once in seven days.'
  const stale = (await send(oneTime)).getByRole('group', { name: 'Proposed routine change' })
  await stale.getByText(/^One time · .*Z$/).waitFor()
  await request('/api/automations/' + routine.id + '/pause', { paused: true })
  const oldRun = await waitFor(async () => (await request(base + '/runs')).find(run => run.prompt === oneTime && run.status === 'completed'), 'stale proposal run')
  await request(base + '/runs/' + oldRun.id + '/routine', { decision: 'allowed' }, 409)
  await stale.getByRole('button', { name: 'Deny', exact: true }).click()
  await stale.getByText('Denied', { exact: true }).waitFor()
  assert.equal((await request(routines)).automations[0].kind, 'cron')

  const retried = 'Please make "' + newName + '" run just once next Monday at 1 PM UTC.'
  await approve(retried, /^One time · .*Z$/)
  const [once] = (await request(routines)).automations
  assert.deepEqual([once.id, once.kind, once.cron, once.paused, once.condition], [routine.id, 'once', null, true, 'previous_completed'])
  assert.ok(Date.parse(once.next_run_at) > Date.now())
  assert.equal(new Date(once.next_run_at).getUTCDay(), 1)
  assert.equal(new Date(once.next_run_at).getUTCHours(), 13)
})

test('working avatars animate off focus and respect reduced motion', { timeout: 100000 }, async t => {
  assert.equal((await fetch(origin + '/api/agents/activity')).status, 401)
  const { login, request } = ownerClient(origin)
  await login()
  const suffix = Date.now()
  const worker = await request('/api/agents', { name: 'Working avatar ' + suffix }, 201)
  const idle = await request('/api/agents', { name: 'Idle avatar ' + suffix }, 201)
  const base = '/api/agents/' + worker.id
  t.after(() => request(base + '/halt', {}))
  await request(base + '/computer', { action: 'start' })
  await waitFor(async () => (await request(base + '/computer')).status === 'running', 'avatar test desktop')

  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await visit(page, origin)
  await page.getByLabel('Owner password').fill(ownerPassword)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const agents = page.getByRole('navigation', { name: 'Agents' })
  const idleButton = agents.getByRole('button', { name: idle.name, exact: true })
  await idleButton.click()
  const workingButton = agents.getByRole('button', { name: worker.name, exact: true })
  const workingAvatar = workingButton.locator('.avatar-working')
  assert.equal(await workingAvatar.count(), 0)

  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const run = await request(base + '/runs', { prompt: 'Start the emergency stop fixture.' }, 201)
  await workingAvatar.waitFor()
  assert.equal(await idleButton.getAttribute('aria-current'), 'page')
  assert.equal(await idleButton.locator('.avatar-working').count(), 0)
  assert.equal(await workingButton.getAttribute('aria-describedby'), 'agent-working')
  // A bare timeout cannot tell a missing animation from an ended run, so report what the page showed.
  let seen
  const animates = (name, label) => waitFor(async () => {
    // Without a short limit, a removed avatar would hold this read for 30 seconds and hide the report.
    seen = await workingAvatar.evaluate(node => ({
      animation: getComputedStyle(node, '::after').animationName, className: node.className,
      reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches, visibility: document.visibilityState,
    }), undefined, { timeout: 1000 }).catch(failure => ({ missing: failure.message.split('\n')[0] }))
    return seen.animation === name
  }, label, 5000).catch(async failure => {
    const status = (await request(base + '/runs')).find(item => item.id === run.id)?.status
    throw new Error(failure.message + '. Last saw ' + JSON.stringify(seen) + ' with the run ' + status, { cause: failure })
  })
  await animates('avatar-working', 'working avatar animation')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await animates('none', 'reduced-motion avatar')
  assert.equal(await workingAvatar.evaluate(node => getComputedStyle(node, '::after').borderTopWidth), '1px')

  await waitFor(async () => (await request(base + '/runs'))
    .some(item => item.id === run.id && item.status === 'completed'), 'avatar test run completion')
  await workingAvatar.waitFor({ state: 'hidden' })
  assert.equal(await workingButton.getAttribute('aria-describedby'), null)

  // A workspace link, in the form MCP returns, survives sign-in and opens its agent at the linked turn.
  assert.equal(await workingButton.getAttribute('aria-current'), null)
  const visitor = await browser.newPage()
  await visit(visitor, origin + '/?agent=' + worker.id + '&run=' + run.id)
  await visitor.getByLabel('Owner password').fill(ownerPassword)
  await visitor.getByRole('button', { name: 'Sign in', exact: true }).click()
  const linkedTurn = visitor.locator('#run-' + run.id + '.linked')
  await linkedTurn.waitFor()
  assert.equal(await linkedTurn.getAttribute('aria-current'), 'location')
  assert.equal(await visitor.getByRole('navigation', { name: 'Agents' })
    .getByRole('button', { name: worker.name, exact: true }).getAttribute('aria-current'), 'page')
  assert.equal(new URL(visitor.url()).search, '')
})

test('reply text streams to the workspace while the run is still working', { timeout: 120000 }, async t => {
  assert.equal((await fetch(origin + '/api/agents/' + randomUUID() + '/events')).status, 401)
  const { login, request } = ownerClient(origin)
  await login()
  const agent = await request('/api/agents', { name: 'Reply stream ' + Date.now() }, 201)
  const base = '/api/agents/' + agent.id
  t.after(() => request(base + '/halt', {}))
  await request(base + '/computer', { action: 'start' })
  await waitFor(async () => (await request(base + '/computer')).status === 'running', 'reply stream desktop')

  // A second owner session reads the stream directly and later signs out.
  const reader = ownerClient(origin)
  await reader.login()
  await reader.response('/api/agents/' + randomUUID() + '/events', undefined, 404)
  const events = await reader.response(base + '/events')
  assert.match(events.headers.get('content-type'), /^text\/event-stream/)
  assert.equal(events.headers.get('x-content-type-options'), 'nosniff')
  const received = []
  const reading = (async () => {
    const decoder = new TextDecoder()
    let buffer = ''
    for await (const chunk of events.body) {
      buffer += decoder.decode(chunk, { stream: true })
      for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
        if (buffer.startsWith('data: ')) received.push(JSON.parse(buffer.slice(6, end)))
      }
    }
  })().catch(() => {})

  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  // Hold back the saved reply of a working run, so only the stream can show its text.
  await page.route('**' + base + '/runs', async route => {
    const saved = await route.fetch()
    const runs = await saved.json()
    await route.fulfill({ response: saved, json: runs.map(run => ['queued', 'running'].includes(run.status) ? { ...run, output: '' } : run) })
  })
  const streaming = page.waitForResponse(response => response.url().endsWith(base + '/events') && response.status() === 200)
  await visit(page, origin + '/?agent=' + agent.id)
  await page.getByLabel('Owner password').fill(ownerPassword)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await streaming

  const run = await request(base + '/runs', { prompt: 'Stream a reply in two parts.' }, 201)
  const turn = page.locator('#run-' + run.id)
  await turn.getByText('First part of the stream.').waitFor()
  assert.equal((await request(base + '/runs')).find(item => item.id === run.id).status, 'running')
  assert.equal(await turn.getByText('Second part of the stream.').count(), 0)
  await turn.getByText('First part of the stream. Second part of the stream.').waitFor()
  const finished = await waitFor(async () => (await request(base + '/runs'))
    .find(item => item.id === run.id && item.status === 'completed'), 'streamed run completion')
  assert.equal(finished.output, 'First part of the stream. Second part of the stream.')

  // The pieces rejoin at their offsets into exactly the saved reply.
  let text = ''
  for (const piece of received.filter(piece => piece.run === run.id)) {
    assert.equal(piece.at, text.length)
    text += piece.text
  }
  assert.equal(text, finished.output)
  assert.ok(received.filter(piece => piece.run === run.id).length > 1)

  await reader.response('/api/logout', {}, 204)
  assert.equal(await Promise.race([reading.then(() => 'closed'), sleep(5000).then(() => 'open')]), 'closed')

  // A stream that is still opening while its session signs out must not stay open either.
  const ended = async stream => {
    try {
      const body = stream.getReader()
      for (;;) if ((await body.read()).done) return true
    } catch {
      return true
    }
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const visitor = ownerClient(origin)
    await visitor.login()
    const opening = visitor.response(base + '/events').catch(() => undefined)
    await visitor.response('/api/logout', {}, 204)
    const opened = await opening
    assert.ok(!opened || await Promise.race([ended(opened.body), sleep(3000).then(() => false)]), 'A stream stayed open after sign-out')
  }
})


test('each agent has its own task limits, and a task stopped at a limit shows its checklist and can be continued', { timeout: 120000 }, async t => {
  const { login, request } = ownerClient(origin)
  await login()
  const agent = await request('/api/agents', { name: 'Task limits ' + Date.now() }, 201)
  const base = '/api/agents/' + agent.id
  t.after(() => request(base + '/halt', {}))
  await request(base + '/computer', { action: 'start' })
  await waitFor(async () => (await request(base + '/computer')).status === 'running', 'task limits desktop')
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await visit(page, origin + '/?agent=' + agent.id)
  await page.getByLabel('Owner password').fill(ownerPassword)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()

  await openAgentSetting(page, 'Task limits')
  const dialog = page.getByRole('dialog', { name: 'Task limits' })
  const turns = dialog.getByLabel('Turns per task')
  const minutes = dialog.getByLabel('Minutes per task')
  assert.deepEqual([await turns.inputValue(), await minutes.inputValue()], ['default', 'default'])
  assert.equal(await turns.locator('option:checked').textContent(), 'Server default (40 turns)')
  assert.equal(await dialog.getByRole('spinbutton').count(), 0, 'A custom value is asked for only when chosen')
  await minutes.selectOption('none')
  await turns.selectOption('custom')
  const custom = dialog.getByLabel('Custom turns')
  assert.equal(await custom.inputValue(), '40')
  await custom.fill('0')
  await custom.press('Enter')
  assert.ok(await dialog.isVisible(), 'A custom limit below one should not save')
  await custom.fill('2')
  await custom.press('Enter')
  await dialog.waitFor({ state: 'detached' })
  assert.deepEqual(await request(base + '/limits'), { turns: 2, minutes: 0, defaults: { turns: 40, minutes: 5 } })
  await openAgentSetting(page, 'Task limits')
  assert.deepEqual([await custom.inputValue(), await minutes.inputValue()], ['2', 'none'])
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })

  const composer = page.getByRole('textbox', { name: 'Message ' + agent.name })
  await composer.fill('Run the checklist fixture.')
  const sendTask = page.getByRole('button', { name: 'Send task', exact: true })
  await waitFor(async () => await sendTask.count() && await sendTask.isEnabled(), 'composer ready for the limited task')
  await composer.press('Enter')
  await page.getByText('This task reached its 2-turn limit.').waitFor()
  const task = page.getByRole('article').filter({ hasText: 'Run the checklist fixture.' })
  assert.equal(await task.getByText('stopped', { exact: true }).count(), 1, 'A task that reached its limit reads as stopped')
  assert.equal(await task.getByText('failed', { exact: true }).count(), 0)
  const steps = page.getByRole('list', { name: 'Checklist' }).getByRole('listitem')
  assert.deepEqual(await steps.allTextContents(), ['Open the report', 'Fill in the totals · in progress', 'Send the summary'])
  assert.deepEqual(await steps.getByRole('checkbox').evaluateAll(boxes => boxes.map(box => [box.checked, box.disabled])),
    [[true, true], [false, true], [false, true]], 'Only finished steps are ticked, and the owner cannot change them')
  const resume = page.getByRole('button', { name: 'Continue', exact: true })
  await resume.focus()
  await page.keyboard.press('Enter')
  // The fixture answers only when the continuation can read the stopped task and its checklist.
  await page.getByText('Continued from the checklist.').waitFor()
  await resume.waitFor({ state: 'detached' })
  const runs = await request(base + '/runs')
  assert.deepEqual(runs.map(run => [run.status, run.limit_reached]), [['failed', 'turns'], ['completed', null]])
})

test('a task that ends with a question offers its answers, and choosing one sends it', { timeout: 120000 }, async t => {
  const { login, request } = ownerClient(origin)
  await login()
  const agent = await request('/api/agents', { name: 'Question ' + Date.now() }, 201)
  const base = '/api/agents/' + agent.id
  t.after(() => request(base + '/halt', {}))
  await request(base + '/computer', { action: 'start' })
  await waitFor(async () => (await request(base + '/computer')).status === 'running', 'question desktop')
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await visit(page, origin + '/?agent=' + agent.id)
  await page.getByLabel('Owner password').fill(ownerPassword)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()

  const composer = page.getByRole('textbox', { name: 'Message ' + agent.name })
  await composer.fill('Run the question fixture.')
  const sendTask = page.getByRole('button', { name: 'Send task', exact: true })
  await waitFor(async () => await sendTask.count() && await sendTask.isEnabled(), 'composer ready for the question task')
  await composer.press('Enter')
  const question = page.getByRole('group', { name: 'Question' })
  await question.getByText('Which report should I send?').waitFor()
  const task = page.getByRole('article').filter({ hasText: 'Run the question fixture.' })
  await task.getByText('Needs answer', { exact: true }).waitFor()
  await task.getByText('I checked both reports.').waitFor()
  const answers = question.getByRole('button')
  assert.deepEqual(await answers.allTextContents(), ['The March report', 'The April report'])
  // Choosing an answer from the keyboard sends it as the next request and leaves a half-typed message alone.
  await composer.fill('Half-typed')
  await waitFor(() => answers.last().isEnabled(), 'answers ready to choose')
  await answers.last().focus()
  await page.keyboard.press('Enter')
  // The fixture replies only when the task that gets the answer is shown the question.
  await page.getByText('Sending the April report.').waitFor()
  assert.equal(await composer.inputValue(), 'Half-typed')
  // An answered question stays as a record of what was asked, without its buttons.
  await answers.first().waitFor({ state: 'detached' })
  assert.deepEqual(await question.getByRole('listitem').allTextContents(), ['The March report', 'The April report'])
  assert.equal(await page.getByText('Needs answer', { exact: true }).count(), 0)
  assert.deepEqual((await request(base + '/runs')).map(run => [run.prompt, run.status, run.question?.options.length ?? null]),
    [['Run the question fixture.', 'completed', 2], ['The April report', 'completed', null]])
})

test('the system log records sign-ins, requests, computers and tasks, and the owner can read and search it', { timeout: 150000 }, async t => {
  assert.equal((await fetch(origin + '/api/system-log')).status, 401, 'Only the owner reads the log')
  const signIn = password => fetch(origin + '/api/login', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ password }),
  })
  const wrong = 'not the password ' + randomUUID()
  // Anyone can fail to sign in, so a burst of failures must not take the log over.
  assert.deepEqual([...new Set((await Promise.all(Array.from({ length: 20 }, () => signIn(wrong)))).map(response => response.status))], [401])
  assert.equal((await fetch(origin + '/api/agents', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Not signed in' }),
  })).status, 401)

  const { login, request, response } = ownerClient(origin)
  const started = new Date(Date.now() - 1000).toISOString()
  await login()
  const agent = await request('/api/agents', { name: 'System log ' + Date.now() }, 201)
  const base = '/api/agents/' + agent.id
  t.after(() => request(base + '/halt', {}))
  await request(base + '/computer', { action: 'start' })
  await waitFor(async () => (await request(base + '/computer')).status === 'running', 'system log desktop')
  const run = await request(base + '/runs', { prompt: 'Stream a reply in two parts.' }, 201)
  await (await response('/api/settings/export')).body.cancel()
  // Entries from before this test belong to the other tests, so everything below looks at this test's own.
  const mine = async (query = '') => (await request('/api/system-log?' + query)).entries.filter(entry => entry.time >= started)
  await waitFor(async () => (await mine('agent=' + agent.id)).some(entry => entry.event === 'task.ended'), 'the task in the system log')

  // A change is recorded when it is carried out, not when its reply has been read. Halting a running computer takes
  // a moment, and a client that hangs up meanwhile must not get the change past the log.
  const session = (await signIn(ownerPassword)).headers.get('set-cookie').split(';')[0]
  await new Promise((resolve, reject) => {
    const { hostname, port } = new URL(origin)
    const socket = connect(Number(port), hostname, () => socket.write(
      `POST ${base}/halt HTTP/1.1\r\nHost: ${hostname}:${port}\r\nOrigin: ${origin}\r\nCookie: ${session}\r\n` +
      'Content-Type: application/json\r\nContent-Length: 2\r\n\r\n{}',
      () => setTimeout(() => { socket.destroy(); resolve() }, 100)))
    socket.on('error', reject)
  })
  await waitFor(async () => (await request(base + '/computer')).haltState === 'halted', 'the halt sent on a connection that hung up')
  await waitFor(async () => (await mine('agent=' + agent.id)).some(entry => entry.route === '/api/agents/:id/halt'),
    'the halt nobody waited for in the system log', 10000)

  const entries = await mine()
  const find = (event, match = {}) => entries.find(entry => entry.event === event && Object.entries(match).every(([key, value]) => entry[key] === value))
  assert.ok(find('owner.signed-in', { service: 'api', level: 'info', method: 'password' }))
  assert.ok(find('api.request', { method: 'POST', route: '/api/agents', status: 201 }))
  assert.ok(find('api.request', { method: 'POST', route: '/api/agents/:id/computer', agent: agent.id, status: 200 }))
  assert.ok(find('api.request', { method: 'GET', route: '/api/settings/export', status: 200 }), 'Taking the settings out is recorded')
  assert.ok(find('computer.start', { service: 'runtime', agent: agent.id }))
  assert.ok(find('task.started', { service: 'dispatcher', agent: agent.id, run: run.id, source: 'owner' }))
  assert.ok(find('task.ended', { agent: agent.id, run: run.id, status: 'completed', level: 'info' }))
  assert.ok(!entries.some(entry => entry.event === 'api.request' && entry.method === 'GET' && !String(entry.route).endsWith('/export')), 'Reading is not recorded')
  assert.ok(!entries.some(entry => entry.event === 'api.request' && entry.status === 401), 'Nor is a request from someone who is not signed in')
  const failed = entries.filter(entry => entry.event === 'owner.sign-in-failed')
  assert.ok(failed.length >= 6 && failed.length <= 12, failed.length + ' of 20 failed sign-ins were written')
  assert.ok(failed.some(entry => /not written one by one/.test(entry.message)))
  const text = JSON.stringify(entries)
  for (const secret of [ownerPassword, wrong, 'Stream a reply', 'System log ']) assert.ok(!text.includes(secret), 'The log must not hold ' + secret.slice(0, 12))

  assert.deepEqual((await mine('problems=1')).filter(entry => entry.level === 'info'), [])
  assert.ok((await mine('agent=' + agent.id)).every(entry => entry.agent === agent.id))
  assert.deepEqual([...new Set((await mine('query=COMPUTER.START')).map(entry => entry.event))], ['computer.start'])
  const older = await request('/api/system-log?before=' + encodeURIComponent(entries.at(2).time))
  assert.ok(older.entries.length && older.entries.every(entry => entry.time < entries.at(2).time), 'Older entries follow from a time')
  await response('/api/system-log?agent=not-an-id', undefined, 400)
  await response('/api/system-log?before=yesterday', undefined, 400)

  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await visit(page, origin)
  await page.getByLabel('Owner password').fill(ownerPassword)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await openSetting(page, 'System log')
  const dialog = page.getByRole('dialog', { name: 'System log' })
  const list = dialog.getByRole('list', { name: 'Log entries, newest first' })
  await list.getByText('owner.signed-in').first().waitFor()
  assert.match(await list.getByRole('listitem').first().innerText(), /owner\.signed-in/, 'The newest entry is this sign-in')

  await dialog.getByLabel('Agent').selectOption({ label: agent.name })
  await dialog.getByRole('button', { name: 'Search', exact: true }).click()
  // The entries shown before stay until the answer arrives, and other tests have tasks of their own in them.
  const rows = await waitFor(async () => {
    const shown = await list.getByRole('listitem').allInnerTexts()
    return shown.length >= 4 && shown.every(row => row.includes('agent ' + agent.name)) && shown
  }, 'this agent’s entries, with the agent shown by name')
  assert.ok(rows.some(row => row.includes('task.ended')))
  assert.ok(!rows.some(row => row.includes('owner.signed-in')))

  await dialog.getByLabel('Agent').selectOption('')
  await dialog.getByLabel('Problems only').check()
  await dialog.getByRole('searchbox', { name: 'Search', exact: true }).fill('sign-in')
  await dialog.getByRole('searchbox', { name: 'Search', exact: true }).press('Enter')
  await list.getByText('Warning · owner.sign-in-failed').first().waitFor()
  assert.ok((await list.getByRole('listitem').allInnerTexts()).every(row => row.includes('owner.sign-in-failed')))

  await dialog.getByRole('searchbox', { name: 'Search', exact: true }).fill('nothing says ' + randomUUID())
  await dialog.getByRole('button', { name: 'Search', exact: true }).click()
  await dialog.getByText('No entries match.').waitFor()
  await page.setViewportSize({ width: 380, height: 720 })
  await dialog.getByRole('searchbox', { name: 'Search', exact: true }).fill('')
  await dialog.getByLabel('Problems only').uncheck()
  await dialog.getByRole('button', { name: 'Search', exact: true }).click()
  await list.getByRole('listitem').first().waitFor()
  assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth), 'The log fits a narrow screen')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await dialog.waitFor({ state: 'hidden' })
})

test('every agent reads the shared folder, the owner lets one change it or turns it off for all, and Files uploads to it', { timeout: 180000 }, async t => {
  const { login, request } = ownerClient(origin)
  await login()
  const stamp = Date.now()
  const [agent, other] = await Promise.all(['Shared folder ', 'Shared reader '].map(name => request('/api/agents', { name: name + stamp }, 201)))
  const base = '/api/agents/' + agent.id
  t.after(() => Promise.all([agent, other].map(item => request('/api/agents/' + item.id + '/halt', {}))))
  t.after(() => request('/api/shared-folder', { enabled: true }))
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await visit(page, origin + '/?agent=' + agent.id)
  await page.getByLabel('Owner password').fill(ownerPassword)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()

  // A new agent may read and change the folder. Its settings say where the folder is, and the owner makes this agent
  // read-only and then lets it change the folder again.
  assert.deepEqual(await request('/api/agents/' + other.id + '/shared-folder'), { access: 'write', enabled: true })
  const dialog = page.getByRole('dialog', { name: 'Shared folder' })
  const access = dialog.getByLabel(agent.name)
  for (const [from, to, saved] of [['Can read and change', 'Can read', 'read'], ['Can read', 'Can read and change', 'write']]) {
    await openAgentSetting(page, 'Shared folder')
    assert.equal(await access.locator('option:checked').textContent(), from)
    await dialog.getByText('/shared', { exact: true }).waitFor()
    assert.equal(await dialog.getByText('turned off for all agents').count(), 0)
    await access.selectOption({ label: to })
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(await request(base + '/shared-folder'), { access: saved, enabled: true })
  }

  // While the computer runs, the setting cannot change, and the dialog says what to do.
  await request(base + '/computer', { action: 'start' })
  await waitFor(async () => (await request(base + '/computer')).status === 'running', 'shared folder desktop')
  await page.getByRole('button', { name: 'Files', exact: true }).waitFor()
  await openAgentSetting(page, 'Shared folder')
  await dialog.getByText('Stop the computer and wait for its tasks to finish before changing this.').waitFor()
  assert.equal(await dialog.getByLabel(agent.name).isDisabled(), true)
  assert.equal(await dialog.getByRole('button', { name: 'Save', exact: true }).isDisabled(), true)
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()

  // Files offers the shared folder to an agent that has it, and a file uploaded there is not in the workspace.
  const filesButton = page.getByRole('button', { name: 'Files', exact: true })
  await waitFor(() => filesButton.isEnabled(), 'the Files button')
  await filesButton.click()
  const files = page.getByRole('dialog', { name: 'Workspace files' })
  const name = 'shared-' + stamp + '.txt'
  await files.getByLabel('Folder').selectOption({ label: 'Shared folder' })
  await files.getByLabel('File to upload').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('One upload for every agent') })
  await files.getByRole('button', { name: 'Upload file' }).click()
  await files.getByText(name + ' uploaded.').waitFor()
  const downloadStarted = page.waitForEvent('download')
  await files.getByRole('link', { name: 'Download ' + name }).click()
  assert.equal((await downloadStarted).suggestedFilename(), name)
  await files.getByLabel('Folder').selectOption({ label: 'This agent’s workspace' })
  await files.getByLabel('File to upload').waitFor()
  await waitFor(async () => !await files.getByRole('link', { name: 'Download ' + name }).count(), 'the workspace listing')
  await page.setViewportSize({ width: 380, height: 720 })
  assert.ok(await files.evaluate(node => node.scrollWidth <= node.clientWidth), 'Files fits a narrow screen')
  await files.getByRole('button', { name: 'Close', exact: true }).click()
  await page.setViewportSize({ width: 1280, height: 720 })

  // An agent the owner made read-only sees the file and is offered no upload.
  assert.deepEqual(await request('/api/agents/' + other.id + '/shared-folder', { access: 'read' }), { access: 'read' })
  await request('/api/agents/' + other.id + '/computer', { action: 'start' })
  await waitFor(async () => (await request('/api/agents/' + other.id + '/computer')).status === 'running', 'shared reader desktop')
  await visit(page, origin + '/?agent=' + other.id)
  await waitFor(() => filesButton.isEnabled(), 'the reader’s Files button')
  await filesButton.click()
  await files.getByLabel('Folder').selectOption({ label: 'Shared folder' })
  await files.getByRole('link', { name: 'Download ' + name }).waitFor()
  await files.getByText('This agent can read the shared folder but not change it.').waitFor()
  await files.getByText('To upload here, let an agent change the folder under Agent settings → Shared folder.').waitFor()
  assert.equal(await files.getByLabel('File to upload').count(), 0)
  await files.getByRole('button', { name: 'Close', exact: true }).click()

  // The owner turns the folder off for all agents under Settings, with the keyboard alone.
  await openSetting(page, 'Shared folder')
  const everyone = dialog.getByRole('checkbox', { name: 'Agents can use the shared folder' })
  await everyone.waitFor()
  assert.equal(await everyone.isChecked(), true)
  await waitFor(() => everyone.evaluate(node => node === document.activeElement), 'the switch has the focus')
  await dialog.getByText('A computer that is running keeps the folder until it restarts').waitFor()
  await page.setViewportSize({ width: 380, height: 720 })
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), 'The switch fits a narrow screen')
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.keyboard.press('Space')
  assert.equal(await everyone.isChecked(), false)
  await page.keyboard.press('Enter')
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(await request('/api/shared-folder'), { enabled: false })

  // The agent's own setting stays and says why the agent has no folder now. Files no longer offers the folder.
  await openAgentSetting(page, 'Shared folder')
  await dialog.getByText('The shared folder is turned off for all agents, so this agent does not have it.').waitFor()
  assert.equal(await dialog.getByLabel(other.name).locator('option:checked').textContent(), 'Can read')
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  const answered = page.waitForResponse(response => response.url().endsWith('/api/agents/' + other.id + '/shared-folder'))
  await filesButton.click()
  await answered
  await files.getByLabel('File to upload').waitFor()
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  assert.equal(await files.getByLabel('Folder').count(), 0)
  await files.getByRole('button', { name: 'Close', exact: true }).click()

  // Cancel leaves the switch as it was, and Save turns the folder on again.
  await openSetting(page, 'Shared folder')
  await everyone.waitFor()
  assert.equal(await everyone.isChecked(), false)
  await everyone.check()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  assert.deepEqual(await request('/api/shared-folder'), { enabled: false })
  await openSetting(page, 'Shared folder')
  await everyone.check()
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(await request('/api/shared-folder'), { enabled: true })
})

test('the owner chooses when idle computers stop, or keeps them on, under Settings', { timeout: 60000 }, async t => {
  const { login, request } = ownerClient(origin)
  await login()
  t.after(() => request('/api/computer-idle-stop', { minutes: 30 }))
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await visit(page, origin)
  await page.getByLabel('Owner password').fill(ownerPassword)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Idle computers' })
  const time = dialog.getByLabel('Stop a computer nobody uses')

  // On by default. The choice has the focus, so the keyboard alone changes it.
  await openSetting(page, 'Idle computers')
  await time.waitFor()
  assert.equal(await time.locator('option:checked').textContent(), 'After 30 minutes')
  assert.deepEqual(await time.locator('option').allTextContents(),
    ['Never', 'After 15 minutes', 'After 30 minutes', 'After 1 hour', 'After 2 hours', 'After 4 hours'])
  await waitFor(() => time.evaluate(node => node === document.activeElement), 'the choice has the focus')
  await dialog.getByText('To send a task from here, start the computer first.').waitFor()
  await page.setViewportSize({ width: 380, height: 720 })
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), 'The dialog fits a narrow screen')
  await page.setViewportSize({ width: 1280, height: 720 })

  // Cancel keeps the time, and Save keeps computers on.
  await time.selectOption({ label: 'After 1 hour' })
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(await request('/api/computer-idle-stop'), { minutes: 30 })
  await openSetting(page, 'Idle computers')
  await time.selectOption({ label: 'Never' })
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(await request('/api/computer-idle-stop'), { minutes: 0 })

  // A time set through the API is offered too, so saving the dialog keeps it.
  await request('/api/computer-idle-stop', { minutes: 45 })
  await openSetting(page, 'Idle computers')
  await time.waitFor()
  assert.equal(await time.locator('option:checked').textContent(), 'After 45 minutes')
  await page.keyboard.press('Enter')
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(await request('/api/computer-idle-stop'), { minutes: 45 })
})

test('the workspace shows what a computer uses, when it is almost full and why it started again, and Settings lists the whole installation', { timeout: 240000 }, async t => {
  assert.equal((await fetch(origin + '/api/usage')).status, 401, 'Only the owner reads what the installation uses')
  const { login, request, response } = ownerClient(origin)
  await login()
  const agent = await request('/api/agents', { name: 'System load ' + Date.now() }, 201)
  const base = '/api/agents/' + agent.id
  t.after(() => request(base + '/halt', {}))
  assert.equal((await request(base + '/computer')).usage, undefined, 'A stopped computer uses nothing')
  await request(base + '/computer', { action: 'start' })
  await waitFor(async () => (await request(base + '/computer')).status === 'running', 'system load desktop')

  // Processor use is the time used since the reading before, so the first reading has none.
  const usage = await waitFor(async () => {
    const computer = await request(base + '/computer')
    return Number.isInteger(computer.usage?.cpu) && computer.usage
  }, 'the computer’s processor and memory use')
  assert.equal(usage.memoryLimit, 1536 * 2 ** 20)
  assert.ok(usage.memory > 100 * 2 ** 20 && usage.memory < usage.memoryLimit, 'A desktop with Chromium holds memory within its limit: ' + usage.memory)
  assert.ok(usage.cpu >= 0 && usage.cpu <= 250, 'A computer has two processors: ' + usage.cpu)

  const load = await request('/api/usage')
  assert.ok(load.host.cpus >= 1 && load.host.memory > usage.memoryLimit)
  const listed = load.agents.find(item => item.id === agent.id)
  assert.deepEqual([listed.name, listed.memoryLimit], [agent.name, usage.memoryLimit])
  const services = load.services.map(service => service.name)
  for (const service of ['api', 'db', 'dispatcher', 'egress', 'runtime']) assert.ok(services.includes(service), service + ' is missing from ' + services)
  // An image that Compose built gives a computer the project's label, which must not make it a service.
  assert.equal(load.services.length, new Set(services).size, 'Each service is listed once: ' + services)
  assert.ok(!services.includes('agent-image') && load.services.every(service => service.memory > 0))

  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await visit(page, origin + '/?agent=' + agent.id)
  await page.getByLabel('Owner password').fill(ownerPassword)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByText(/^Processor \d+% · Memory (\d+ MB|[\d.]+ GB) of 1\.5 GB$/).waitFor()

  await openSetting(page, 'System load')
  const dialog = page.getByRole('dialog', { name: 'System load' })
  const row = dialog.getByRole('table', { name: 'Agent computers that are running' }).getByRole('row').filter({ hasText: agent.name })
  await waitFor(async () => /^\d+%$/.test(await row.getByRole('cell').first().innerText()), 'this computer’s processor use in the list')
  assert.match(await row.getByRole('cell').last().innerText(), /^(\d+ MB|[\d.]+ GB) of 1\.5 GB$/)
  const runtimeRow = dialog.getByRole('table', { name: 'OpenBorg’s own services' }).getByRole('row').filter({ hasText: 'runtime' })
  assert.match(await runtimeRow.getByRole('cell').last().innerText(), /^\d+ MB$/, 'A service has no limit of its own')
  await dialog.getByText(/^OpenBorg is using \d+\.\d of \d+ processors and [\d.]+ (MB|GB) of [\d.]+ GB of the memory Docker has\.$/).waitFor()
  await page.setViewportSize({ width: 380, height: 720 })
  assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth), 'The list fits a narrow screen')
  await page.setViewportSize({ width: 1280, height: 720 })
  await dialog.getByRole('button', { name: 'Close' }).click()
  await dialog.waitFor({ state: 'hidden' })

  // A program in the computer takes memory until the computer holds more than nine tenths of its limit, and keeps
  // using it. Memory that is only held is swapped out at the limit, and the reading then stays below nine tenths.
  const guest = 'openborg-agent-' + agent.id
  // One reading can be low or stale, for example just after memory was released, so it tops up until the computer is full.
  const fill = () => waitFor(async () => {
    const { usage: now } = await request(base + '/computer')
    if (now.memory >= now.memoryLimit * 0.9) return true
    execFileSync('docker', ['exec', '-d', '-u', 'borgdesk', guest, 'node', '-e',
      `const hold = Buffer.alloc(${Math.max(Math.round(now.memoryLimit * 0.94 - now.memory), 2 ** 20)}, 1); setInterval(() => hold.fill(1), 300); setTimeout(() => process.exit(), 200000)`], { timeout: 15000 })
    await new Promise(resolve => setTimeout(resolve, 3000))
  }, 'the computer to fill', 60000)
  const release = () => execFileSync('docker', ['exec', '-u', 'borgdesk', guest, 'pkill', '-f', 'hold = Buffer'], { timeout: 15000 })
  const warnings = async () => (await request('/api/system-log?agent=' + agent.id)).entries.filter(entry => entry.event === 'computer.memory')
  const figure = page.getByText(/^Processor \d+% · Memory /)
  await fill()
  await page.getByText(/^Processor \d+% · Memory (\d+ MB|[\d.]+ GB) of 1\.5 GB · almost full$/).waitFor({ timeout: 15000 })
  assert.equal(await figure.getAttribute('class'), 'error')
  assert.equal(await figure.getAttribute('title'), 'Memory is almost full. A page that needs more makes the computer start again.')
  await openSetting(page, 'System load')
  await waitFor(async () => /^(\d+ MB|[\d.]+ GB) of 1\.5 GB · almost full$/.test(await row.getByRole('cell').last().innerText()), 'the full computer in the list')
  assert.equal(await row.getByRole('cell').last().getAttribute('class'), 'error')
  await dialog.getByRole('button', { name: 'Close' }).click()
  // The system log says it once, however many readings follow, with what the computer held and its limit.
  const [warning, ...more] = await waitFor(async () => { const found = await warnings(); return found.length && found }, 'the full computer in the system log')
  assert.deepEqual([more.length, warning.service, warning.level, warning.limit], [0, 'runtime', 'warn', 1536])
  assert.ok(warning.megabytes >= 1536 * 0.9 && warning.megabytes <= 1536, 'megabytes: ' + warning.megabytes)
  await sleep(2500)
  assert.equal((await warnings()).length, 1, 'One entry while the computer stays full')
  // With room again the figure loses its warning. A computer that fills again is logged again.
  release()
  await page.getByText(/^Processor \d+% · Memory (\d+ MB|[\d.]+ GB) of 1\.5 GB$/).waitFor({ timeout: 15000 })
  assert.equal(await figure.getAttribute('class'), null)
  await fill()
  await waitFor(async () => (await warnings()).length === 2, 'a second entry for a computer that filled again')
  release()
  await page.getByText(/^Processor \d+% · Memory (\d+ MB|[\d.]+ GB) of 1\.5 GB$/).waitFor({ timeout: 15000 })

  // The browser ends by itself, as it does when the computer runs out of memory. Docker starts the computer again
  // within seconds, and the workspace says that it happened and what the computer gave as the reason.
  execFileSync('docker', ['exec', '-u', 'borgdesk', 'openborg-agent-' + agent.id, 'pkill', '-o', 'chromium'], { timeout: 15000 })
  const notice = page.getByRole('status').filter({ hasText: 'This computer started again by itself' })
  await notice.waitFor({ timeout: 30000 })
  assert.match(await notice.innerText(), /started again by itself at \d{1,2}:\d{2}( [AP]M)?, and its open pages are gone\. It said: “The browser closed\.”/)
  assert.equal((await request(base + '/computer')).restarted.message, 'The browser closed.')
  // The page was watching the desktop when the computer went, and the system log says which side ended that.
  const closed = await waitFor(async () => (await request('/api/system-log?agent=' + agent.id)).entries.find(entry => entry.event === 'desktop.closed'),
    'the desktop session that the computer ended in the system log', 20000)
  assert.deepEqual([closed.service, closed.level, closed.mode, closed.reason], ['runtime', 'warn', 'watch', 'The computer closed the session.'])
  await notice.getByRole('button', { name: 'Dismiss' }).click()
  await notice.waitFor({ state: 'hidden' })
  await waitFor(async () => !(await request(base + '/computer')).restarted, 'the notice dismissed for every device')
  await visit(page, origin + '/?agent=' + agent.id)
  await page.getByText(/^Processor (\d+%|…) · Memory (\d+ MB|[\d.]+ GB) of 1\.5 GB$/).waitFor({ timeout: 60000 })
  assert.equal(await notice.count(), 0, 'A dismissed notice does not come back with the page')

  // A restart the owner asks for is not one to explain.
  await waitFor(async () => (await request(base + '/computer')).status === 'running', 'the computer after it started again', 60000)
  await request(base + '/computer', { action: 'restart' })
  assert.equal((await request(base + '/computer')).restarted, undefined)
  await response('/api/agents/' + randomUUID() + '/computer/restarted', {}, 404, 'DELETE')
})

test('the owner gives a computer that is almost full more memory while it runs, and chooses the amount in agent settings', { timeout: 240000 }, async t => {
  const { login, request } = ownerClient(origin)
  await login()
  const agent = await request('/api/agents', { name: 'Computer memory ' + Date.now() }, 201)
  const base = '/api/agents/' + agent.id
  t.after(() => request(base + '/halt', {}))
  await request(base + '/computer', { action: 'start' })
  await waitFor(async () => (await request(base + '/computer')).status === 'running', 'computer memory desktop')
  const guest = 'openborg-agent-' + agent.id
  const inspect = format => execFileSync('docker', ['inspect', '-f', format, guest], { encoding: 'utf8', timeout: 15000 }).trim()
  const sameComputer = inspect('{{.Id}} {{.State.StartedAt}}')
  const { host } = await request(base + '/memory')
  assert.ok(host >= 3072, 'This check gives a computer 3 GB, and Docker has ' + host + ' MB')

  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await visit(page, origin + '/?agent=' + agent.id)
  await page.getByLabel('Owner password').fill(ownerPassword)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByText(/^Processor (\d+%|…) · Memory (\d+ MB|[\d.]+ GB) of 1\.5 GB$/).waitFor()
  const more = page.getByRole('button', { name: 'More memory', exact: true })
  assert.equal(await more.count(), 0, 'A computer with room offers nothing')

  // Programs fill the computer and keep using what they hold, as a large page does. A computer that has just started
  // gives up some of what it held when memory gets tight, so a further program makes up for what the first one freed.
  await waitFor(async () => {
    const { usage: now } = await request(base + '/computer')
    if (now.memory >= now.memoryLimit * 0.92) return true
    execFileSync('docker', ['exec', '-d', '-u', 'borgdesk', guest, 'node', '-e',
      `const hold = Buffer.alloc(${Math.round(now.memoryLimit * 0.95 - now.memory)}, 1); setInterval(() => hold.fill(1), 300); setTimeout(() => process.exit(), 200000)`], { timeout: 15000 })
    await sleep(5000)
  }, 'the computer to fill', 60000)
  const holding = () => execFileSync('docker', ['exec', '-u', 'borgdesk', guest, 'pgrep', '-f', 'hold = Buffer'], { encoding: 'utf8', timeout: 15000 }).trim()
  await page.getByText(/ of 1\.5 GB · almost full$/).waitFor({ timeout: 30000 })
  const program = holding()

  // The warning leads to the choice. It offers what every computer gets and the larger amounts Docker has.
  await more.click()
  const dialog = page.getByRole('dialog', { name: 'Computer memory' })
  const choice = dialog.getByRole('combobox', { name: agent.name })
  assert.equal(await choice.inputValue(), '')
  assert.deepEqual(await choice.locator('option').allInnerTexts(),
    ['Server default (1.5 GB)', ...[2048, 3072, 4096, 6144, 8192, 12288, 16384].filter(amount => amount <= host).map(amount => (amount / 1024).toFixed(1) + ' GB')])
  await dialog.getByText(/^More memory reaches a running computer at once\. Less applies when the computer next starts\. Docker has [\d.]+ GB for everything OpenBorg runs/).waitFor()
  await page.setViewportSize({ width: 380, height: 720 })
  assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth), 'The choice fits a narrow screen')
  await page.setViewportSize({ width: 1280, height: 720 })
  await choice.selectOption({ label: '3.0 GB' })
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })

  // The same computer has room at once. It did not start again, and the program that filled it still runs.
  await page.getByText(/^Processor \d+% · Memory (\d+ MB|[\d.]+ GB) of 3\.0 GB$/).waitFor({ timeout: 15000 })
  assert.equal(await more.count(), 0)
  assert.deepEqual([inspect('{{.Id}} {{.State.StartedAt}}'), inspect('{{.HostConfig.Memory}}'), holding()], [sameComputer, String(3072 * 2 ** 20), program])
  assert.equal((await request(base + '/memory')).megabytes, 3072)

  // Agent settings shows the choice. Escape leaves it as it is.
  await openAgentSetting(page, 'Computer memory')
  assert.equal(await choice.inputValue(), '3072')
  await choice.selectOption({ label: '2.0 GB' })
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  assert.equal((await request(base + '/memory')).megabytes, 3072)
  // Going back to what every computer gets is saved, and waits until the computer is stopped: it keeps its pages.
  await openAgentSetting(page, 'Computer memory')
  await choice.selectOption({ label: 'Server default (1.5 GB)' })
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal((await request(base + '/memory')).megabytes, null)
  assert.deepEqual([inspect('{{.Id}} {{.State.StartedAt}}'), inspect('{{.HostConfig.Memory}}'), holding()], [sameComputer, String(3072 * 2 ** 20), program])
  await request(base + '/computer', { action: 'restart' })
  await page.getByText(/^Processor (\d+%|…) · Memory (\d+ MB|[\d.]+ GB) of 1\.5 GB$/).waitFor({ timeout: 90000 })
  assert.equal(inspect('{{.HostConfig.Memory}}'), String(1536 * 2 ** 20))
})

test('delete an agent by confirming its name in workspace settings', { timeout: 60000 }, async t => {
  const owner = ownerClient(origin)
  await owner.login()
  const agent = await owner.request('/api/agents', { name: 'Browser delete ' + Date.now() }, 201)
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  await visit(page, origin + '/?agent=' + agent.id)
  await page.getByLabel('Owner password').fill(ownerPassword)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await openAgentSetting(page, 'Delete agent')
  const dialog = page.getByRole('dialog', { name: 'Delete agent' })
  const confirm = dialog.getByRole('button', { name: 'Delete agent' })
  assert.ok(await confirm.isDisabled())
  await dialog.getByRole('textbox').fill('another bot')
  assert.ok(await confirm.isDisabled())
  await page.keyboard.press('Escape')
  await page.getByRole('heading', { name: agent.name, exact: true }).waitFor()
  await openAgentSetting(page, 'Delete agent')
  await dialog.getByRole('textbox').fill(agent.name)
  await page.keyboard.press('Enter')
  await dialog.waitFor({ state: 'detached' })
  await page.getByRole('heading', { name: agent.name, exact: true }).waitFor({ state: 'detached' })
  assert.ok(!(await owner.request('/api/agents')).some(item => item.id === agent.id))
})
