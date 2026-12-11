'use strict'

const launcher = window.openborgLauncher
const form = document.querySelector('form')
const address = document.querySelector('#address')
const status = document.querySelector('#status')
const connect = form.querySelector('button')
const start = document.querySelector('#start')
const other = document.querySelector('#other')
const saved = localStorage.getItem('openborg-server')
address.value = saved || 'http://localhost:4080'
// Someone who connected to a server before sees that form again.
other.open = !!saved && localStorage.getItem('openborg-last') !== 'own'
launcher.progress(text => { status.textContent = text })
// The window takes the height of its content, so nothing is cut off at the bottom.
const content = document.querySelector('main')
new ResizeObserver(() => launcher.fit(content.getBoundingClientRect().height)).observe(content)
const say = error => { status.textContent = String(error.message ?? error).replace(/^.*Error: /, '') }

const update = document.querySelector('#update')
launcher.updates(({ label, busy, version }) => {
  document.querySelector('#version').textContent = 'Version ' + version
  update.textContent = label
  update.disabled = busy
  update.hidden = false
})
update.addEventListener('click', () => { void launcher.update() })
document.querySelector('#vault').addEventListener('click', () => { void launcher.vault() })

// Start OpenBorg needs Docker running and a model key. Say which is missing, and look again when the window comes
// back, such as after the Key vault closes, and every few seconds while Docker is down.
const dockerNote = document.querySelector('#docker')
let busy = false
let checking
let ready = false
async function check() {
  if (checking) return checking
  checking = (async () => {
    try {
      const own = await launcher.own()
      dockerNote.querySelector('span').textContent = own.docker
      dockerNote.hidden = !own.docker
      // What keeps Start OpenBorg from working: no key yet, or the keys cannot be reached.
      const needs = document.querySelector('#needs-key')
      needs.textContent = own.problem || 'Add a model key in the Key vault to start.'
      needs.hidden = own.keys > 0 && !own.problem
      ready = (!own.docker || own.dockerStarts) && own.keys > 0 && !own.problem
      start.disabled = busy || !ready
      start.textContent = own.running ? 'Open OpenBorg' : 'Start OpenBorg'
      return own
    } finally {
      checking = undefined
    }
  })()
  return checking
}
window.addEventListener('focus', () => { void check() })
launcher.changed(() => { void check() })
setInterval(() => { if (!dockerNote.hidden && !document.hidden) void check() }, 4000)

async function run(action) {
  busy = true
  start.disabled = connect.disabled = true
  try {
    await action()
    status.textContent = ''
  } catch (error) {
    say(error)
  } finally {
    busy = false
    connect.disabled = false
    void check()
  }
}

start.addEventListener('click', () => run(async () => {
  status.textContent = 'Starting OpenBorg…'
  await launcher.start()
  localStorage.setItem('openborg-last', 'own')
}))

form.addEventListener('submit', event => {
  event.preventDefault()
  return run(async () => {
    status.textContent = 'Connecting…'
    localStorage.setItem('openborg-server', await launcher.connect(address.value))
    localStorage.setItem('openborg-last', 'server')
  })
})

// Opening the app again opens its own OpenBorg again, when that is what was used last and it can.
void check().then(own => {
  if (own.made && ready && localStorage.getItem('openborg-last') === 'own') start.click()
})
