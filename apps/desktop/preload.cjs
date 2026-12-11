'use strict'

const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('openborgLauncher', {
  connect: address => ipcRenderer.invoke('openborg:connect', address),
  // The app's own OpenBorg: how many model keys it has, whether it was made, and what keeps Docker from running it,
  // or, with dockerStarts, the stopped Docker the app starts first.
  own: () => ipcRenderer.invoke('openborg:own'),
  start: () => ipcRenderer.invoke('openborg:start'),
  vault: () => ipcRenderer.invoke('openborg:vault'),
  // The height the launcher's content needs, so the window shows all of it.
  fit: height => ipcRenderer.send('openborg:fit', height),
  changed: look => ipcRenderer.on('openborg:changed', () => look()),
  // What the app is doing while a connection takes longer, such as starting a local OpenBorg.
  progress: show => ipcRenderer.on('openborg:status', (_event, text) => show(String(text))),
  // The installed version and what the update button offers now. Choosing it checks, updates or restarts.
  updates: show => ipcRenderer.on('openborg:update', (_event, update) => show({
    label: String(update.label), busy: update.busy === true, version: String(update.version),
  })),
  update: () => ipcRenderer.invoke('openborg:update')
})
