'use strict'

const { contextBridge, ipcRenderer } = require('electron')
// The model keys window. It sees a key's name, provider and last four characters, never the whole key.
contextBridge.exposeInMainWorld('openborgKeys', {
  state: () => ipcRenderer.invoke('openborg:keys', 'state'),
  add: key => ipcRenderer.invoke('openborg:keys', 'add', key),
  change: (id, changes) => ipcRenderer.invoke('openborg:keys', 'change', id, changes),
  remove: id => ipcRenderer.invoke('openborg:keys', 'remove', id),
  connect: port => ipcRenderer.invoke('openborg:keys', 'connect', port),
  disconnect: () => ipcRenderer.invoke('openborg:keys', 'disconnect'),
  login: on => ipcRenderer.invoke('openborg:keys', 'login', on === true),
  touchId: on => ipcRenderer.invoke('openborg:keys', 'touchId', on === true),
})
