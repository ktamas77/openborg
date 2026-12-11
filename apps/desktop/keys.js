'use strict'

const keys = window.openborgKeys
const list = document.querySelector('#keys')
const form = document.querySelector('#add')
const status = document.querySelector('#status')
const names = { anthropic: 'Anthropic', openai: 'OpenAI', xai: 'xAI', gemini: 'Gemini', openrouter: 'OpenRouter', compatible: 'OpenAI-compatible' }
const provider = document.querySelector('#provider')
// A compatible endpoint has an address, and may need no key.
function showEndpoint() {
  const compatible = provider.value === 'compatible'
  document.querySelector('#endpoint-field').hidden = !compatible
  document.querySelector('#endpoint').required = compatible
  document.querySelector('#secret').required = !editing && !compatible
}
provider.addEventListener('change', showEndpoint)
let editing

const say = error => { status.textContent = error ? String(error.message ?? error).replace(/^.*Error: /, '') : '' }

function edit(key) {
  editing = key
  document.querySelector('#form-title').textContent = key ? 'Change ' + key.name : 'Add a key'
  form.querySelector('button[type=submit]').textContent = key ? 'Save' : 'Add key'
  document.querySelector('#cancel').hidden = !key
  document.querySelector('#secret-help').hidden = !key
  document.querySelector('#provider').disabled = !!key
  document.querySelector('#provider').value = key?.provider ?? 'anthropic'
  document.querySelector('#endpoint').value = key?.endpoint ?? ''
  document.querySelector('#limit').value = key?.dailyLimit ?? ''
  showEndpoint()
  document.querySelector('#name').value = key?.name ?? ''
  document.querySelector('#secret').value = ''
  if (key) document.querySelector('#name').focus()
}

const results = { limit: 'Daily limit reached', unreachable: 'Provider unreachable', sent: 'Sending' }
// The newest calls: when, with which key, for which agent, and what the provider answered.
function showUsage(usage) {
  document.querySelector('#usage-empty').hidden = usage.length > 0
  document.querySelector('#usage').hidden = usage.length === 0
  document.querySelector('#usage tbody').replaceChildren(...usage.map(entry => {
    const row = document.createElement('tr')
    for (const text of [new Date(entry.at).toLocaleString(), entry.name, entry.agent.slice(0, 8),
      results[entry.status] ?? (entry.status >= 200 && entry.status < 300 ? 'OK' : 'HTTP ' + entry.status)]) {
      row.append(Object.assign(document.createElement('td'), { textContent: text }))
    }
    return row
  }))
}

async function show() {
  const { keys: items, usage, installation, own, problem, keychain, openAtLogin, touchId } = await keys.state()
  document.querySelector('#touch-id-field').hidden = touchId === undefined
  document.querySelector('#touch-id').checked = touchId === true
  showUsage(usage)
  document.querySelector('#login-field').hidden = !installation && !own
  document.querySelector('#login').checked = openAtLogin
  if (problem) status.textContent = problem
  document.querySelector('#keychain').hidden = keychain
  list.replaceChildren(...items.map(key => {
    const item = document.createElement('li')
    const label = document.createElement('span')
    label.textContent = key.name
    const detail = document.createElement('small')
    detail.textContent = [names[key.provider], key.endpoint, key.ending ? 'ends in ' + key.ending : 'no key',
      key.today + (key.dailyLimit ? ' of ' + key.dailyLimit : '') + ' today'].filter(Boolean).join(' · ')
    label.append(detail)
    const change = document.createElement('button')
    change.type = 'button'
    change.className = 'link'
    change.textContent = 'Change'
    change.setAttribute('aria-label', 'Change ' + key.name)
    change.addEventListener('click', () => edit(key))
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'link'
    remove.textContent = 'Delete'
    remove.setAttribute('aria-label', 'Delete ' + key.name)
    remove.addEventListener('click', () => act(() => keys.remove(key.id)))
    item.append(label, change, remove)
    return item
  }))
  if (!items.length) list.replaceChildren(Object.assign(document.createElement('li'), { textContent: 'No keys yet.' }))
  document.querySelector('#install').textContent = (own ? 'The OpenBorg this app runs, on port ' + own.port + ', uses these keys. ' : '') + (installation
    ? 'The OpenBorg on port ' + installation.port + ' (' + installation.folder + ') uses these keys. '
    : 'To use them for an OpenBorg in Docker that you installed yourself, move its provider keys here. They leave its .env file, and it sends model calls through this app. ')
    + (installation || own ? 'The app stays in the tray while its windows are closed; quit it there.' : '')
  document.querySelector('#connect').hidden = !!installation
  document.querySelector('#disconnect').hidden = !installation
}

async function act(change) {
  say()
  for (const button of document.querySelectorAll('button')) button.disabled = true
  try {
    await change()
    await show()
  } catch (error) {
    say(error)
  } finally {
    for (const button of document.querySelectorAll('button')) button.disabled = false
  }
}

form.addEventListener('submit', event => {
  event.preventDefault()
  const fields = { name: document.querySelector('#name').value, secret: document.querySelector('#secret').value, endpoint: document.querySelector('#endpoint').value,
    dailyLimit: document.querySelector('#limit').value === '' ? (editing ? 0 : '') : Number(document.querySelector('#limit').value) }
  void act(async () => {
    if (editing) await keys.change(editing.id, fields)
    else await keys.add({ ...fields, provider: document.querySelector('#provider').value })
    edit()
  })
})
document.querySelector('#login').addEventListener('change', event => { void act(() => keys.login(event.target.checked)) })
document.querySelector('#touch-id').addEventListener('change', event => { void act(() => keys.touchId(event.target.checked)) })
document.querySelector('#cancel').addEventListener('click', () => edit())
document.querySelector('#connect').addEventListener('submit', event => {
  event.preventDefault()
  status.textContent = 'Moving the keys and restarting OpenBorg…'
  void act(() => keys.connect(document.querySelector('#port').value))
})
document.querySelector('#disconnect').addEventListener('click', () => {
  status.textContent = 'Giving the keys back and restarting OpenBorg…'
  void act(() => keys.disconnect())
})
void act(async () => {})
// Keeps today's counts and the recent use current while the window is open.
setInterval(() => { if (!document.hidden) void show().catch(() => {}) }, 5000)
