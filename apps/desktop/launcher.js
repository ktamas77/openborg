'use strict'

const form = document.querySelector('form')
const address = document.querySelector('#address')
const status = document.querySelector('#status')
const button = form.querySelector('button')
address.value = localStorage.getItem('openborg-server') || 'http://localhost:4080'
window.openborgLauncher.progress(text => { status.textContent = text })

form.addEventListener('submit', async event => {
  event.preventDefault()
  button.disabled = true
  status.textContent = 'Connecting…'
  try {
    localStorage.setItem('openborg-server', await window.openborgLauncher.connect(address.value))
    status.textContent = ''
  } catch (error) {
    status.textContent = error.message.replace(/^.*Error: /, '')
  } finally {
    button.disabled = false
  }
})
