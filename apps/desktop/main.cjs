'use strict'

const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, safeStorage, session, shell, systemPreferences, Tray } = require('electron')
const { createServer } = require('node:http')
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { connectedEnv, disconnectedEnv, envKeys, keyServer, managerEnv, openStore, providers } = require('./model-keys.cjs')
const { answering, changeEnv, dockerAdvice, dockerBridge, dockerContexts, dockerState, freePort, localInstall, localPassword, newOwn, ownCompose, ownEnv, startLocal, startOwn, useContext } = require('./local.cjs')
const dockers = require('./docker-runtime.cjs')
const { loginItem, startedHidden } = require('./login.cjs')
const { externalLink, loopback, parseServer, sameOrigin } = require('./server.cjs')
const { updateLabel, watchUpdates } = require('./update.cjs')
const { checkDownload, releaseFolder } = require('./update-signature.cjs')

app.enableSandbox()
// One app per profile: it holds the key port, so starting it again, such as from the applications menu while it sits in
// the tray, shows the running app instead.
if (!app.requestSingleInstanceLock()) app.exit(0)
app.on('second-instance', () => showWindow())
const securePreferences = { contextIsolation: true, nodeIntegration: false, sandbox: true }
const launcherURL = pathToFileURL(join(__dirname, 'launcher.html')).href
// Windows shows a notification only for the identity its Start menu shortcut carries, which is the installer's app ID.
if (process.platform === 'win32') app.setAppUserModelId('com.openborg.desktop')
let launcher
let workspace
let updates
let notice // Held so that the notification is still there to click.
let keysWindow
let keyStore
let keyProblem // Why OpenBorg cannot reach the keys, shown in the model keys window.
// Where OpenBorg in Docker reaches this app for its model keys. The port stays the same so that its .env stays right.
// Tests on a computer whose own app holds it use another.
const keyPort = Number(process.env.OPENBORG_DESKTOP_KEY_PORT) || 4070
const keysURL = pathToFileURL(join(__dirname, 'keys.html')).href
const login = loginItem({ app })
let tray

// While the app keeps the keys of an installation, OpenBorg needs it running, so it stays in the tray (the menu bar on
// macOS) when its windows close, and can start at login.
function updateTray() {
  if (!keyStore?.state().installation && !keyStore?.state().own) {
    tray?.destroy()
    tray = undefined
    return
  }
  tray ??= new Tray(nativeImage.createFromPath(join(__dirname, 'port.png')).resize({ width: 16, height: 16 }))
  tray.setToolTip('OpenBorg keeps the model keys for the OpenBorg on this computer')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open OpenBorg', click: showWindow },
    { label: 'Key vault…', click: openKeys },
    { label: 'Open at login', type: 'checkbox', checked: login.enabled(), click: item => { login.set(item.checked); updateTray() } },
    { type: 'separator' },
    { label: 'Quit OpenBorg', role: 'quit' },
  ]))
}

function showWindow() {
  const open = [workspace, launcher].find(window => window && !window.isDestroyed())
  if (open) open.show()
  else openLauncher()
}

function keys() {
  // Linux without a keyring: the keys stay in a file only this user can read, which is no worse than the .env file.
  if (process.platform === 'linux' && !safeStorage.isEncryptionAvailable()) safeStorage.setUsePlainTextEncryption(true)
  if (!safeStorage.isEncryptionAvailable()) throw new Error('This computer has no keychain the app can keep keys in.')
  keyStore ??= openStore(join(app.getPath('userData'), 'model-keys'), {
    read: file => readFileSync(file), write: (file, data) => writeFileSync(file, data, { mode: 0o600 }),
    encrypt: text => safeStorage.encryptString(text), decrypt: data => safeStorage.decryptString(data),
  })
  return keyStore
}

// Listens where the containers reach this computer: its loopback, which Docker Desktop and OrbStack forward
// host.docker.internal to, and on Linux the Docker bridge, which host-gateway names.
const listening = new Set()
function serveKeys(hosts) {
  for (const host of hosts.filter(host => host && !listening.has(host))) {
    listening.add(host)
    const server = createServer(keyServer(keys()))
    // Another program on the port would receive OpenBorg's model calls, though never a key. Say so, and connect nothing.
    server.on('error', error => {
      listening.delete(host)
      keyProblem = 'Port ' + keyPort + ' on ' + host + ' is in use by another program, so OpenBorg cannot reach the keys. Quit that program and restart this app. (' + error.code + ')'
      if (keyStore?.state().installation) dialog.showErrorBox('OpenBorg model keys', keyProblem)
    })
    server.listen(keyPort, host)
  }
}

// On Linux, host-gateway names the Docker bridge, so the app listens there too. Docker knows its address even while the
// bridge carries no container and the system lists it as down.
async function serveBridge() {
  if (process.platform === 'linux') serveKeys([await dockerBridge()])
}

function openKeys() {
  if (keysWindow) return keysWindow.focus()
  keysWindow = new BrowserWindow({
    title: 'Key vault', width: 600, height: 760, minWidth: 380, minHeight: 420,
    backgroundColor: '#12191c', autoHideMenuBar: true,
    webPreferences: { ...securePreferences, preload: join(__dirname, 'keys-preload.cjs') }
  })
  restrictNavigation(keysWindow.webContents)
  keysWindow.once('closed', () => {
    keysWindow = undefined
    // The launcher offers Start OpenBorg once there is a key.
    if (launcher && !launcher.isDestroyed()) launcher.webContents.send('openborg:changed')
  })
  void keysWindow.loadURL(keysURL)
}

const fromKeys = event => keysWindow && event.sender === keysWindow.webContents
  && event.senderFrame === event.sender.mainFrame && event.senderFrame.url === keysURL

const confirm = async options => (await dialog.showMessageBox(keysWindow, { type: 'question', noLink: true, defaultId: 0, cancelId: 1, ...options })).response === 0

// Linux without a keyring: the file is readable by this user only, as the .env file was, but not encrypted.
const hasKeychain = () => process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'
const touchIdAvailable = () => process.platform === 'darwin' && systemPreferences.canPromptTouchID()

// Keys go into an unencrypted file only once the owner agrees.
async function allowPlainStorage() {
  if (hasKeychain() || keys().state().plainAccepted) return
  if (!await confirm({ message: 'Keep the model keys without encryption?', buttons: ['Keep them', 'Cancel'],
    detail: 'This computer has no keyring, so the keys go into a file only your user can read, as in the .env file, but unencrypted. Install GNOME Keyring or KWallet and restart the app to encrypt them.' })) {
    throw new Error('Nothing was saved. Install a keyring to encrypt the keys, or agree to keep them unencrypted.')
  }
  keys().set('plainAccepted', true)
}

// With Touch ID turned on, changing, deleting or moving keys asks for it first.
async function ownerPresent(reason) {
  if (!keys().state().touchId) return
  try {
    await systemPreferences.promptTouchID(reason)
  } catch {
    throw new Error('Touch ID did not confirm it, so nothing changed.')
  }
}

const keyActions = {
  state: () => ({
    keys: keys().list(), usage: keys().usage(30), installation: keys().state().installation, problem: keyProblem,
    own: keys().state().own && { port: keys().state().own.port },
    keychain: hasKeychain(), openAtLogin: login.enabled(),
    touchId: touchIdAvailable() ? keys().state().touchId === true : undefined,
  }),
  async touchId(on) {
    if (!touchIdAvailable()) throw new Error('This Mac cannot use Touch ID.')
    // Turning it off needs Touch ID too, and turning it on shows that it works.
    try {
      await systemPreferences.promptTouchID(on ? 'ask for Touch ID before model keys change' : 'stop asking for Touch ID')
    } catch {
      throw new Error('Touch ID did not confirm it, so nothing changed.')
    }
    keys().set('touchId', on === true)
  },
  login(on) {
    login.set(on === true)
    updateTray()
  },
  async add(key) {
    await allowPlainStorage()
    keys().add(key)
  },
  async change(id, changes) {
    await ownerPresent('change a model key')
    keys().change(id, { name: changes?.name, secret: changes?.secret, endpoint: changes?.endpoint, dailyLimit: changes?.dailyLimit })
  },
  async remove(id) {
    const key = keys().list().find(item => item.id === id)
    if (key) await ownerPresent('delete the model key ' + key.name)
    if (key && await confirm({ message: 'Delete the key ' + key.name + '?', detail: 'Agents that use it switch to the first other ' + providers[key.provider].name + ' key. This cannot be undone.', buttons: ['Delete', 'Cancel'] })) keys().remove(id)
  },
  async connect(port) {
    await serveBridge()
    if (keyProblem) throw new Error(keyProblem)
    if (!/^[0-9]{1,5}$/.test(String(port))) throw new Error('Enter the port OpenBorg uses, such as 4080.')
    await ownerPresent('move the model keys of OpenBorg into this app')
    await allowPlainStorage()
    const install = await localInstall(String(port))
    if (!install) throw new Error('No running OpenBorg in Docker uses port ' + port + ' on this computer. Start it first.')
    if (!await confirm({ message: 'Keep the model keys of the OpenBorg in ' + install.folder + '?',
      detail: 'The app takes the provider keys from its .env file and removes them there. OpenBorg then sends model calls through this app, so keep it open while agents work. OpenBorg restarts its API and dispatcher.',
      buttons: ['Move the keys', 'Cancel'] })) return
    const text = readFileSync(join(install.folder, '.env'), 'utf8')
    // The keys are saved here before they leave the file.
    for (const found of envKeys(text)) {
      const known = keys().state().keys.some(key => key.provider === found.provider && key.secret === found.secret && key.endpoint === found.endpoint)
      if (!known) keys().add({ name: providers[found.provider].name + ' from .env', ...found })
    }
    await changeEnv(install, text, connectedEnv(text, { address: 'http://host.docker.internal:' + keyPort, tokens: keys().state().tokens }))
    keys().connect({ port: String(port), folder: install.folder })
    updateTray()
  },
  async disconnect() {
    const { installation } = keys().state()
    if (!installation || !await confirm({ message: 'Give the keys back to the OpenBorg in ' + installation.folder + '?',
      detail: 'The first key of each provider goes back into its .env file, and OpenBorg uses those keys for every agent. OpenBorg restarts its API and dispatcher.',
      buttons: ['Give them back', 'Cancel'] })) return
    await ownerPresent('give the model keys back to OpenBorg')
    const install = await localInstall(installation.port)
    if (!install || install.folder !== installation.folder) throw new Error('Start the OpenBorg on port ' + installation.port + ' first.')
    const text = readFileSync(join(install.folder, '.env'), 'utf8')
    await changeEnv(install, text, disconnectedEnv(text, keys().state().keys))
    keys().disconnect()
    updateTray()
  },
}

ipcMain.handle('openborg:keys', (event, action, ...input) => {
  if (!fromKeys(event) || !Object.hasOwn(keyActions, action)) throw new Error('Change model keys in the model keys window.')
  return keyActions[action](...input)
})

const fromLauncher = event => launcher && event.sender === launcher.webContents
  && event.senderFrame === event.sender.mainFrame && event.senderFrame.url === launcherURL

// Shows the update state where the owner looks: the application menu and the launcher.
function showUpdate(state) {
  const update = { id: 'update', label: updateLabel(state), enabled: state.phase !== 'downloading', click: () => void updates.act() }
  const mac = process.platform === 'darwin'
  const modelKeys = { id: 'model-keys', label: 'Key vault…', click: openKeys }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ label: 'OpenBorg', submenu: [
      { role: 'about', label: 'About OpenBorg' }, update, { type: 'separator' }, modelKeys, { type: 'separator' }, { role: 'services' }, { type: 'separator' },
      { role: 'hide', label: 'Hide OpenBorg' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' },
      { role: 'quit', label: 'Quit OpenBorg' },
    ] }] : []),
    { role: 'fileMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
    ...(mac ? [] : [{ label: 'Help', submenu: [modelKeys, update] }]),
  ]))
  if (launcher && !launcher.isDestroyed()) {
    launcher.webContents.send('openborg:update', { label: update.label, busy: !update.enabled, version: app.getVersion() })
  }
}

function askAboutUpdate(options) {
  const parent = [workspace, launcher].find(window => window && !window.isDestroyed() && window.isVisible())
  return parent ? dialog.showMessageBox(parent, { noLink: true, ...options }) : dialog.showMessageBox({ noLink: true, ...options })
}

function notifyAboutUpdate({ title, body }, click) {
  if (!Notification.isSupported()) return
  notice = new Notification({ title, body })
  notice.once('click', click)
  notice.show()
}

function restrictNavigation(contents, allowed = () => false, origin) {
  // Nothing opens another window here. A workspace link to another site opens in the system browser instead.
  contents.setWindowOpenHandler(({ url }) => {
    const link = origin && externalLink(url, origin)
    if (link) shell.openExternal(link).catch(() => {})
    return { action: 'deny' }
  })
  for (const event of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
    contents.on(event, details => {
      if (!allowed(details.url)) details.preventDefault()
    })
  }
}

function openLauncher() {
  launcher = new BrowserWindow({
    title: 'OpenBorg Launcher', width: 500, height: 460, minWidth: 380, minHeight: 400,
    backgroundColor: '#12191c', autoHideMenuBar: true,
    webPreferences: { ...securePreferences, preload: join(__dirname, 'preload.cjs') }
  })
  restrictNavigation(launcher.webContents)
  launcher.once('closed', () => { launcher = undefined })
  launcher.webContents.on('did-finish-load', () => showUpdate(updates.state()))
  void launcher.loadURL(launcherURL)
}

ipcMain.handle('openborg:update', event => {
  if (!fromLauncher(event)) throw new Error('Update from the OpenBorg launcher.')
  void updates.act()
})

// The sign-in page of a local OpenBorg in the workspace window, and nothing else there: not a frame, and not a
// workspace file, which an agent could have written.
// The page's own URL cannot tell: a page can change it with history.pushState. The address the window last loaded a
// document from can, and only the sign-in page is loaded from /.
let workspaceServer
let signInLoaded = false
const fromLocalSignIn = event => workspace && workspaceServer && loopback(workspaceServer) && signInLoaded
  && event.sender === workspace.webContents && event.senderFrame === event.sender.mainFrame
  && sameOrigin(event.senderFrame.url, workspaceServer.origin)
const shortFolder = folder => folder.startsWith(homedir() + '/') ? '~' + folder.slice(homedir().length) : folder

ipcMain.handle('openborg:local-password', async event => {
  if (!fromLocalSignIn(event)) return undefined
  const found = await localPassword(workspaceServer.port || '80')
  return found ? { file: shortFolder(join(found.folder, '.env')) } : undefined
})

ipcMain.handle('openborg:sign-in-locally', async event => {
  if (!fromLocalSignIn(event)) throw new Error('Sign in from OpenBorg on this computer.')
  const found = await localPassword(workspaceServer.port || '80')
  if (!found) throw new Error('OPENBORG_PASSWORD was not found in this installation’s .env file.')
  const response = await workspace.webContents.session.fetch(workspaceServer.origin + '/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: workspaceServer.origin },
    body: JSON.stringify({ password: found.password }),
  })
  if (!response.ok) throw new Error(response.status === 401 ? 'The password in .env does not match. Restart OpenBorg after changing it.' : 'Sign-in failed.')
})

// The workspace window for a server, not shown until its page loads.
function workspaceWindow(url) {
  const storage = session.fromPartition('persist:openborg-workspaces')
  storage.setPermissionCheckHandler(() => false)
  storage.setPermissionRequestHandler((_contents, _permission, decide) => decide(false))
  const window = new BrowserWindow({
    title: `OpenBorg · ${url.host}`, width: 1440, height: 960, minWidth: 480, minHeight: 540,
    show: false, backgroundColor: '#12191c', autoHideMenuBar: true,
    webPreferences: { ...securePreferences, session: storage, ...(loopback(url) && { preload: join(__dirname, 'workspace-preload.cjs') }) }
  })
  workspace = window
  workspaceServer = url
  signInLoaded = false
  window.webContents.on('did-navigate', (_event, address) => {
    signInLoaded = sameOrigin(address, url.origin) && new URL(address).pathname === '/'
  })
  window.on('page-title-updated', event => event.preventDefault())
  restrictNavigation(window.webContents, destination => sameOrigin(destination, url.origin), url.origin)
  async function selectPasskey(_event, { frame, relyingPartyId, accounts }, select) {
    let credentialId
    try {
      if (window.isDestroyed() || !frame || frame !== window.webContents.mainFrame
          || !sameOrigin(frame.url, url.origin) || relyingPartyId !== url.hostname || !accounts.length) return
      if (accounts.length === 1) {
        credentialId = accounts[0].credentialId
      } else {
        const { response } = await dialog.showMessageBox(window, {
          title: 'Choose a passkey', message: 'Sign in to ' + url.host,
          buttons: [...accounts.map(account => account.displayName || account.name || 'Passkey'), 'Cancel'],
          defaultId: accounts.length, cancelId: accounts.length, noLink: true,
        }).catch(() => ({ response: accounts.length }))
        credentialId = accounts[response]?.credentialId
      }
    } finally {
      select(credentialId)
    }
  }
  storage.on('select-webauthn-account', selectPasskey)
  window.once('closed', () => {
    storage.off('select-webauthn-account', selectPasskey)
    workspace = undefined
    launcher?.show()
  })
  return window
}

// The Docker that runs OpenBorg on this computer, and the owner's choices about it.
let dockerChoices
const ownerChoices = () => dockerChoices ??= dockers.choices(join(app.getPath('userData'), 'docker.json'))
let localDocker

// The Docker the app would start, or its name when it would ask. Nothing when DOCKER_HOST names another engine, which
// the app cannot tell how to start, or when no Docker it knows is installed.
function startableDocker() {
  if (process.env.DOCKER_HOST) return undefined
  const found = dockers.installed()
  const chosen = found.find(docker => docker.kind === ownerChoices().runtime) ?? (found.length === 1 ? found[0] : undefined)
  return found.length ? { found, chosen, name: chosen?.name ?? found.map(docker => docker.name).join(' or ') } : undefined
}

// When Docker does not answer, starts the Docker installed here, and asks which one when there are several. Resolves to
// a sentence saying why it could not, or to nothing when Docker answers or the app knows no Docker to start.
async function ensureDocker(show) {
  const startable = startableDocker()
  const contexts = startable && await dockerContexts()
  const current = startable && dockers.fromContext(contexts?.current, startable.found, process.platform)
  if (await dockerState() === 'running') {
    localDocker = current
    return undefined
  }
  if (!startable) return undefined
  const { found } = startable
  let chosen = startable.chosen
  if (!chosen) {
    const options = {
      type: 'question', noLink: true, message: 'Which Docker should run OpenBorg?',
      detail: 'Docker is not running. The app starts the one you choose, then OpenBorg.',
      buttons: [...found.map(docker => docker.name), 'Cancel'], cancelId: found.length,
      defaultId: Math.max(0, found.findIndex(docker => docker.kind === current?.kind)),
      checkboxLabel: 'Always start this one', checkboxChecked: true,
    }
    const { response, checkboxChecked } = await (launcher ? dialog.showMessageBox(launcher, options) : dialog.showMessageBox(options))
    if (response >= found.length) return dockerAdvice.stopped
    chosen = found[response]
    if (checkboxChecked) ownerChoices().save({ runtime: chosen.kind })
  }
  // A Colima profile other than the default one is the one the current context names.
  if (current?.kind === chosen.kind) chosen = current
  show('Starting ' + chosen.name + '…')
  try {
    await dockers.start(chosen)
  } catch (error) {
    if (ownerChoices().runtime === chosen.kind) ownerChoices().save({ runtime: undefined })
    return chosen.name + ' did not start. ' + error.message
  }
  const name = dockers.contextOf(chosen)
  if (contexts?.all.includes(name) && contexts.current !== name) useContext(name)
  for (let second = 0; second < 180; second += 2) {
    if (await dockerState() === 'running') {
      localDocker = chosen
      return undefined
    }
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  return chosen.name + ' started, but Docker is not answering yet. Try again in a moment.'
}

// Once OpenBorg on this computer is open, offers to start its Docker when the owner signs in to the computer, unless
// that is already so, the owner turned it off in that Docker's settings, or the owner said no here before.
async function offerStartAtSignIn(parent) {
  try {
    if (process.env.DOCKER_HOST) return
    const docker = localDocker ?? dockers.fromContext((await dockerContexts())?.current, dockers.installed(), process.platform)
    if (!docker || ownerChoices().declined.includes(docker.kind) || await dockers.signInStart(docker) !== 'unset') return
    if (parent.isDestroyed()) return
    const { response } = await dialog.showMessageBox(parent, {
      type: 'question', noLink: true, defaultId: 0, cancelId: 1,
      message: 'Start ' + docker.name + ' when you sign in to this computer?',
      detail: 'OpenBorg on this computer is then ready without starting Docker first. ' + dockers.signInPlace(docker, process.platform),
      buttons: ['Start at sign-in', 'No'],
    })
    if (response !== 0) return ownerChoices().save({ declined: [...ownerChoices().declined, docker.kind] })
    await dockers.startAtSignIn(docker)
  } catch (error) {
    dialog.showErrorBox('Start Docker at sign-in', error.message)
  }
}

ipcMain.handle('openborg:connect', async (event, input) => {
  if (!fromLauncher(event) || typeof input !== 'string') throw new Error('Connect from the OpenBorg launcher.')
  let url
  try { url = parseServer(input) } catch (error) {
    throw new Error(error instanceof TypeError ? 'Enter a complete server address.' : error.message)
  }
  if (workspace) throw new Error('Close the current workspace to connect to another server.')
  const window = workspaceWindow(url)
  let problem
  try {
    await window.loadURL(url.href).catch(async failure => {
      // Nothing listens on this computer. OpenBorg may be installed in Docker and stopped, so start it and open it again.
      if (failure.code !== 'ERR_CONNECTION_REFUSED' || !loopback(url)) throw failure
      const show = text => { if (!event.sender.isDestroyed()) event.sender.send('openborg:status', text) }
      problem = await ensureDocker(show)
      if (problem) throw failure
      show('Starting OpenBorg on this computer…')
      problem = await startLocal(url.port || '80') ?? await answering(url.origin)
      if (problem) throw failure
      await window.loadURL(url.href)
    })
    window.show()
    launcher.hide()
    if (loopback(url)) void offerStartAtSignIn(window)
    return url.origin
  } catch {
    if (!window.isDestroyed()) window.destroy()
    throw new Error(problem ? `Nothing answers at ${url.origin}. ${problem}`
      : `Could not open ${url.origin}. Check the server address, network and certificate.`)
  }
})

// The app's own OpenBorg: what the launcher needs to offer Start OpenBorg.
ipcMain.handle('openborg:own', async event => {
  if (!fromLauncher(event)) throw new Error('Ask from the OpenBorg launcher.')
  let count = 0
  let problem = keyProblem
  try { count = keys().list().length } catch (error) { problem = error.message }
  const own = keyStore?.state().own
  // Whether it already runs, so the launcher offers to open it rather than start it.
  const running = !!own && await fetch('http://localhost:' + own.port + '/health', { signal: AbortSignal.timeout(1500) }).then(response => response.ok, () => false)
  const state = await dockerState()
  // A stopped Docker the app can start does not keep Start OpenBorg from working: the app starts it first.
  const startable = state === 'stopped' ? startableDocker() : undefined
  const docker = startable ? 'Docker is not running. The launcher starts ' + startable.name + ' when you start or connect.' : dockerAdvice[state] ?? ''
  return { keys: count, made: !!own, running, docker, dockerStarts: !!startable, problem }
})

// The launcher grows and shrinks with what it shows, such as the server form or a note about Docker.
ipcMain.on('openborg:fit', (event, height) => {
  if (!fromLauncher(event) || !Number.isFinite(height)) return
  const [width] = launcher.getContentSize()
  launcher.setContentSize(width, Math.min(900, Math.max(400, Math.ceil(height))))
})

ipcMain.handle('openborg:vault', event => {
  if (!fromLauncher(event)) throw new Error('Open the Key vault from the OpenBorg launcher.')
  openKeys()
})

// The Compose files of the release this app belongs to: packaged with the app, or from the checkout it runs from.
function composeFiles() {
  const places = { 'docker-compose.yml': '../../docker-compose.yml', 'compose.images.yml': '../../infrastructure/deployment/compose.images.yml' }
  return Object.fromEntries(ownCompose.map(name => {
    const file = [join(__dirname, name), join(__dirname, places[name])].find(path => existsSync(path))
    if (!file) throw new Error('This copy of the app has no OpenBorg to start. Connect to a server instead.')
    return [name, readFileSync(file)]
  }))
}

// Makes the app's own OpenBorg the first time, starts it, and opens it signed in. Nobody types an address, port or
// password: the app keeps them with the model keys.
ipcMain.handle('openborg:start', async event => {
  if (!fromLauncher(event)) throw new Error('Start OpenBorg from the launcher.')
  if (workspace) throw new Error('Close the current workspace first.')
  if (!keys().list().length) throw new Error('Add a model key in the Key vault first.')
  await serveBridge()
  if (keyProblem) throw new Error(keyProblem)
  const say = text => { if (!event.sender.isDestroyed()) event.sender.send('openborg:status', text) }
  const stopped = await ensureDocker(say)
  if (stopped) throw new Error(stopped)
  let own = keys().state().own
  say(own ? 'Starting OpenBorg…' : 'Setting up OpenBorg. The first start downloads it, which takes a few minutes…')
  if (!own) {
    own = newOwn(await freePort(), process.env.OPENBORG_DESKTOP_PROJECT || undefined)
    // Kept before the first start, which makes the database with these secrets.
    keys().set('own', own)
    updateTray()
  }
  const problem = await startOwn(own, {
    folder: join(app.getPath('userData'), 'openborg'), files: composeFiles(),
    env: ownEnv(own, { version: app.getVersion(), manager: managerEnv({ address: 'http://host.docker.internal:' + keyPort, tokens: keys().state().tokens }) }),
  })
  if (problem) throw new Error(problem)
  const url = new URL('http://localhost:' + own.port)
  say('Opening OpenBorg…')
  const late = await answering(url.origin, 120)
  if (late) throw new Error(late)
  const window = workspaceWindow(url)
  try {
    const response = await window.webContents.session.fetch(url.origin + '/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: url.origin },
      body: JSON.stringify({ password: own.secrets.OPENBORG_PASSWORD }),
    })
    if (!response.ok) throw new Error('OpenBorg did not accept the app’s sign-in (HTTP ' + response.status + ').')
    await window.loadURL(url.href)
    window.show()
    launcher.hide()
    void offerStartAtSignIn(window)
    return url.origin
  } catch (error) {
    if (!window.isDestroyed()) window.destroy()
    throw error
  }
})

app.whenReady().then(() => {
  // A copy that runs from source has no release to compare with, and its updater answers that it does not update.
  updates = watchUpdates({
    updater: require('electron-updater').autoUpdater, version: app.getVersion(),
    dialog: askAboutUpdate, notify: notifyAboutUpdate, open: address => shell.openExternal(address), show: showUpdate,
    verify: ({ downloadedFile, version }) => checkDownload({
      file: downloadedFile, version, fetch: net.fetch, publicKey: readFileSync(join(__dirname, 'update-key.pem')),
      folder: releaseFolder(readFileSync(join(process.resourcesPath, 'app-update.yml'), 'utf8'), version),
    }),
  })
  showUpdate(updates.state())
  try {
    serveKeys(['127.0.0.1'])
    void serveBridge()
    updateTray()
  } catch (error) { keyProblem = error.message }
  // A start at login opens no window when the app keeps keys: the tray is enough.
  if (!(tray && startedHidden(process.argv, app))) openLauncher()
  void updates.check()
  setInterval(() => void updates.check(), 6 * 60 * 60 * 1000)
})
app.on('activate', () => { if (!launcher && !workspace) openLauncher() })
app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !tray) app.quit() })
