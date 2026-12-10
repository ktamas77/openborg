'use strict'

const { app, BrowserWindow, dialog, ipcMain, Menu, net, Notification, session, shell } = require('electron')
const { readFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { answering, localPassword, startLocal } = require('./local.cjs')
const { externalLink, loopback, parseServer, sameOrigin } = require('./server.cjs')
const { updateLabel, watchUpdates } = require('./update.cjs')
const { checkDownload, releaseFolder } = require('./update-signature.cjs')

app.enableSandbox()
const securePreferences = { contextIsolation: true, nodeIntegration: false, sandbox: true }
const launcherURL = pathToFileURL(join(__dirname, 'launcher.html')).href
// Windows shows a notification only for the identity its Start menu shortcut carries, which is the installer's app ID.
if (process.platform === 'win32') app.setAppUserModelId('com.openborg.desktop')
let launcher
let workspace
let updates
let notice // Held so that the notification is still there to click.

const fromLauncher = event => launcher && event.sender === launcher.webContents
  && event.senderFrame === event.sender.mainFrame && event.senderFrame.url === launcherURL

// Shows the update state where the owner looks: the application menu and the launcher.
function showUpdate(state) {
  const update = { id: 'update', label: updateLabel(state), enabled: state.phase !== 'downloading', click: () => void updates.act() }
  const mac = process.platform === 'darwin'
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ label: 'OpenBorg', submenu: [
      { role: 'about', label: 'About OpenBorg' }, update, { type: 'separator' }, { role: 'services' }, { type: 'separator' },
      { role: 'hide', label: 'Hide OpenBorg' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' },
      { role: 'quit', label: 'Quit OpenBorg' },
    ] }] : []),
    { role: 'fileMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
    ...(mac ? [] : [{ label: 'Help', submenu: [update] }]),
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
    title: 'OpenBorg', width: 500, height: 420, minWidth: 380, minHeight: 380,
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

ipcMain.handle('openborg:connect', async (event, input) => {
  if (!fromLauncher(event) || typeof input !== 'string') throw new Error('Connect from the OpenBorg launcher.')
  let url
  try { url = parseServer(input) } catch (error) {
    throw new Error(error instanceof TypeError ? 'Enter a complete server address.' : error.message)
  }
  if (workspace) throw new Error('Close the current workspace to connect to another server.')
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
  let problem
  try {
    await window.loadURL(url.href).catch(async failure => {
      // Nothing listens on this computer. OpenBorg may be installed in Docker and stopped, so start it and open it again.
      if (failure.code !== 'ERR_CONNECTION_REFUSED' || !loopback(url)) throw failure
      if (!event.sender.isDestroyed()) event.sender.send('openborg:status', 'Starting OpenBorg on this computer…')
      problem = await startLocal(url.port || '80') ?? await answering(url.origin)
      if (problem) throw failure
      await window.loadURL(url.href)
    })
    window.show()
    launcher.hide()
    return url.origin
  } catch {
    if (!window.isDestroyed()) window.destroy()
    throw new Error(problem ? `Nothing answers at ${url.origin}. ${problem}`
      : `Could not open ${url.origin}. Check the server address, network and certificate.`)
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
  openLauncher()
  void updates.check()
  setInterval(() => void updates.check(), 6 * 60 * 60 * 1000)
})
app.on('activate', () => { if (!launcher && !workspace) openLauncher() })
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
