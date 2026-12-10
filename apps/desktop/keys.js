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
  showEndpoint()
  document.querySelector('#name').value = key?.name ?? ''
  document.querySelector('#secret').value = ''
  if (key) document.querySelector('#name').focus()
}

async function show() {
  const { keys: items, installation, problem, keychain, openAtLogin } = await keys.state()
  document.querySelector('#login-field').hidden = !installation
  document.querySelector('#login').checked = openAtLogin
  if (problem) status.textContent = problem
  document.querySelector('#keychain').hidden = keychain
  list.replaceChildren(...items.map(key => {
    const item = document.createElement('li')
    const label = document.createElement('span')
    label.textContent = key.name
    const detail = document.createElement('small')
    detail.textContent = [names[key.provider], key.endpoint, key.ending ? 'ends in ' + key.ending : 'no key'].filter(Boolean).join(' · ')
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
  document.querySelector('#install').textContent = installation
    ? 'The OpenBorg on port ' + installation.port + ' (' + installation.folder + ') uses these keys. The app stays in the tray while its windows are closed; quit it there.'
    : 'Move the provider keys of an OpenBorg in Docker here. They leave its .env file, and it sends model calls through this app.'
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
  const fields = { name: document.querySelector('#name').value, secret: document.querySelector('#secret').value, endpoint: document.querySelector('#endpoint').value }
  void act(async () => {
    if (editing) await keys.change(editing.id, fields)
    else await keys.add({ ...fields, provider: document.querySelector('#provider').value })
    edit()
  })
})
document.querySelector('#login').addEventListener('change', event => { void act(() => keys.login(event.target.checked)) })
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
