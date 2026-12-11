'use strict'

const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('openborgLauncher', {
  connect: address => ipcRenderer.invoke('openborg:connect', address),
  // Why Docker cannot run an OpenBorg on this computer, or an empty string when it can.
  docker: () => ipcRenderer.invoke('openborg:docker'),
  // What the app is doing while a connection takes longer, such as starting a local OpenBorg.
  progress: show => ipcRenderer.on('openborg:status', (_event, text) => show(String(text))),
  // The installed version and what the update button offers now. Choosing it checks, updates or restarts.
  updates: show => ipcRenderer.on('openborg:update', (_event, update) => show({
    label: String(update.label), busy: update.busy === true, version: String(update.version),
  })),
  update: () => ipcRenderer.invoke('openborg:update')
})
