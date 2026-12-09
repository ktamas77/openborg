'use strict'

const { app, BrowserWindow, dialog, ipcMain, session, shell } = require('electron')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { answering, startLocal } = require('./local.cjs')
const { externalLink, loopback, parseServer, sameOrigin } = require('./server.cjs')

app.enableSandbox()
const securePreferences = { contextIsolation: true, nodeIntegration: false, sandbox: true }
const launcherURL = pathToFileURL(join(__dirname, 'launcher.html')).href
let launcher
let workspace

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
  void launcher.loadURL(launcherURL)
}

ipcMain.handle('openborg:connect', async (event, input) => {
  if (!launcher || event.sender !== launcher.webContents || event.senderFrame !== event.sender.mainFrame
      || event.senderFrame.url !== launcherURL || typeof input !== 'string') {
    throw new Error('Connect from the OpenBorg launcher.')
  }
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
    webPreferences: { ...securePreferences, session: storage }
  })
  workspace = window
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

app.whenReady().then(openLauncher)
app.on('activate', () => { if (!launcher && !workspace) openLauncher() })
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
