'use strict'

const form = document.querySelector('form')
const address = document.querySelector('#address')
const status = document.querySelector('#status')
const button = form.querySelector('button')
address.value = localStorage.getItem('openborg-server') || 'http://localhost:4080'
window.openborgLauncher.progress(text => { status.textContent = text })

const update = document.querySelector('#update')
window.openborgLauncher.updates(({ label, busy, version }) => {
  document.querySelector('#version').textContent = 'Version ' + version
  update.textContent = label
  update.disabled = busy
  update.hidden = false
})
update.addEventListener('click', () => { void window.openborgLauncher.update() })

// For an OpenBorg on this computer, say when Docker cannot run it, and clear that once Docker answers.
const dockerNote = document.querySelector('#docker')
const local = () => {
  try { return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(address.value).hostname) } catch { return false }
}
let checking
async function checkDocker() {
  if (!local()) { dockerNote.hidden = true; return }
  if (checking) return
  checking = true
  try {
    const advice = await window.openborgLauncher.docker()
    dockerNote.textContent = advice
    dockerNote.hidden = !advice
  } catch {
    dockerNote.hidden = true
  } finally {
    checking = false
  }
}
void checkDocker()
address.addEventListener('change', () => { void checkDocker() })
window.addEventListener('focus', () => { void checkDocker() })
// While Docker is down, look again every few seconds, so the note goes away when it starts.
setInterval(() => { if (!dockerNote.hidden && !document.hidden) void checkDocker() }, 4000)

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
