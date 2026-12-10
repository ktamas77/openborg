'use strict'

const { contextBridge, ipcRenderer } = require('electron')
// Only for an OpenBorg in Docker on this computer. The app signs in with the password from the installation's .env
// file itself, so the page never sees it.
contextBridge.exposeInMainWorld('openborgDesktop', {
  localPassword: () => ipcRenderer.invoke('openborg:local-password'),
  signInLocally: () => ipcRenderer.invoke('openborg:sign-in-locally'),
})
