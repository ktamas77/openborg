'use strict'

const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('openborgLauncher', {
  connect: address => ipcRenderer.invoke('openborg:connect', address),
  // What the app is doing while a connection takes longer, such as starting a local OpenBorg.
  progress: show => ipcRenderer.on('openborg:status', (_event, text) => show(String(text)))
})
