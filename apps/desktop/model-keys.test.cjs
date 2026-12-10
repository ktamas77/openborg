'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { createServer } = require('node:http')
const { connectedEnv, destination, disconnectedEnv, envKeys, keyServer, openStore } = require('./model-keys.cjs')

// A store in memory, "encrypted" by reversing the text, so a test sees that nothing is written in the clear.
function memoryStore(files = new Map()) {
  return openStore('keys', {
    read: file => { if (!files.has(file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return files.get(file) },
    write: (file, data) => files.set(file, data),
    encrypt: text => [...text].reverse().join(''),
    decrypt: data => [...data].reverse().join(''),
  })
}
const agent = '4f24acfa-1f91-4da1-9bb1-35c9ffa99542'
const other = '9a9b1c1d-1f91-4da1-9bb1-35c9ffa99542'

test('model keys are kept encrypted, listed without their secrets, and changed or removed', () => {
  const files = new Map()
  const store = memoryStore(files)
  const work = store.add({ name: 'Work', provider: 'anthropic', secret: 'sk-ant-work-0001' })
  store.add({ name: 'Personal', provider: 'anthropic', secret: 'sk-ant-personal-0002' })
  assert.ok(!files.get('keys').includes('sk-ant-work'), 'The file does not hold a secret in the clear')
  assert.deepEqual(memoryStore(files).list().map(key => [key.name, key.provider, key.ending]), [['Work', 'anthropic', '0001'], ['Personal', 'anthropic', '0002']])
  assert.ok(!JSON.stringify(store.list()).includes('sk-ant'))
  store.change(work, { name: 'Work account', secret: '' })
  assert.equal(store.keyFor(agent, 'anthropic').secret, 'sk-ant-work-0001', 'An empty secret keeps the old one')
  for (const wrong of [{ name: '', provider: 'anthropic', secret: 'sk-ant-1234567' }, { name: 'A', provider: 'other', secret: 'sk-1234567' },
    { name: 'A', provider: 'openai', secret: 'short' }, { name: 'A', provider: 'openai', secret: 'sk-12 34567' }]) {
    assert.throws(() => store.add(wrong))
  }
  store.choose(agent, work, true)
  store.remove(work)
  assert.equal(store.keyFor(agent, 'anthropic').name, 'Personal', 'A removed key is no agent’s choice any more')
  assert.throws(() => store.change(work, { name: 'Gone' }), /no longer there/)
  assert.throws(() => openStore('keys', { read: () => 'garbage', write() {}, encrypt: x => x, decrypt: x => x }), /could not be read/)
})

test('an agent uses the key chosen for it, or the provider’s first key', () => {
  const store = memoryStore()
  const first = store.add({ name: 'First', provider: 'openai', secret: 'sk-first-0001' })
  const second = store.add({ name: 'Second', provider: 'openai', secret: 'sk-second-0002' })
  assert.equal(store.keyFor(agent, 'openai').id, first)
  assert.equal(store.choose(agent, second, true), true)
  assert.equal(store.keyFor(agent, 'openai').id, second)
  assert.equal(store.keyFor(other, 'openai').id, first, 'Another agent keeps the default')
  store.choose(agent, second, false)
  assert.equal(store.keyFor(agent, 'openai').id, first)
  assert.equal(store.choose(agent, '00000000-0000-4000-8000-000000000000', true), false)
  assert.equal(store.keyFor(agent, 'xai'), undefined)
})

test('the provider keys move from .env to the app and back', () => {
  const env = 'OPENBORG_PASSWORD=owner\nANTHROPIC_API_KEY="sk-ant-from-env"\nOPENAI_API_KEY=\nGEMINI_API_KEY=gm-key-123\n'
  assert.deepEqual(envKeys(env), [{ provider: 'anthropic', secret: 'sk-ant-from-env' }, { provider: 'gemini', secret: 'gm-key-123' }])
  const connected = connectedEnv(env, { address: 'http://host.docker.internal:4070', tokens: { settings: 's1', relay: 'r1' } })
  assert.ok(!/API_KEY/.test(connected), 'No provider key stays in .env')
  assert.match(connected, /^OPENBORG_PASSWORD=owner$/m)
  assert.match(connected, /^OPENBORG_KEY_MANAGER=desktop$/m)
  assert.match(connected, /^OPENBORG_CLOUD_SETTINGS=http:\/\/host\.docker\.internal:4070\/settings$/m)
  assert.match(connected, /^OPENBORG_RELAY_TOKEN=r1$/m)
  // Connecting again replaces the settings instead of adding a second set.
  assert.equal(connectedEnv(connected, { address: 'http://host.docker.internal:4070', tokens: { settings: 's1', relay: 'r1' } }), connected)
  const back = disconnectedEnv(connected, [{ provider: 'gemini', secret: 'gm-1' }, { provider: 'gemini', secret: 'gm-2' }, { provider: 'anthropic', secret: 'sk-ant-1' }])
  assert.equal(back, 'OPENBORG_PASSWORD=owner\nANTHROPIC_API_KEY=sk-ant-1\nGEMINI_API_KEY=gm-1\n')
})

test('the relay goes only to the model routes OpenBorg uses', () => {
  assert.equal(destination('anthropic', 'v1/messages').href, 'https://api.anthropic.com/v1/messages')
  assert.equal(destination('openrouter', 'v1/responses').href, 'https://openrouter.ai/api/v1/responses')
  assert.equal(destination('gemini', 'v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse').href,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse')
  for (const [provider, suffix] of [['anthropic', 'v1/files'], ['openai', 'v1/messages'], ['gemini', 'v1beta/models/x:generateContent'], ['compatible', 'v1/responses'], ['toString', 'v1/responses']]) {
    assert.equal(destination(provider, suffix), undefined, provider + ' ' + suffix)
  }
})

test('OpenBorg lists and chooses keys, and its model calls reach the provider with the chosen key', async t => {
  const store = memoryStore()
  const anthropic = store.add({ name: 'Anthropic team', provider: 'anthropic', secret: 'sk-ant-team-9999' })
  store.add({ name: 'OpenAI', provider: 'openai', secret: 'sk-openai-8888' })
  const seen = []
  const provider = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      seen.push({ path: req.url, key: req.headers['x-api-key'] ?? req.headers.authorization, relayToken: String(req.headers.authorization).includes(store.state().tokens.relay), body })
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: done\n\n')
    })
  })
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve))
  const upstream = 'http://127.0.0.1:' + provider.address().port
  const app = createServer(keyServer(store, { upstreams: { anthropic: upstream + '/v1/messages', openai: upstream + '/v1/responses' } }))
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve))
  t.after(() => { app.close(); provider.close() })
  const base = 'http://127.0.0.1:' + app.address().port
  const { settings, relay } = store.state().tokens
  const call = (path, token, init = {}) => fetch(base + path, { ...init, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...init.headers } })

  assert.equal((await call('/settings/' + agent + '/keys', 'wrong')).status, 401)
  assert.equal((await call('/settings/' + agent + '/keys', relay)).status, 401, 'The relay token does not open the settings')
  const listed = await (await call('/settings/' + agent + '/keys', settings)).json()
  assert.deepEqual(listed.map(key => [key.name, key.provider, key.selected]), [['Anthropic team', 'anthropic', false], ['OpenAI', 'openai', false]])
  assert.ok(!JSON.stringify(listed).includes('sk-'), 'OpenBorg never sees a secret')
  assert.equal((await call('/settings/' + agent + '/keys/' + anthropic, settings, { method: 'PUT' })).status, 200)
  assert.equal((await (await call('/settings/' + agent + '/keys', settings)).json())[0].selected, true)
  assert.equal((await call('/settings/' + agent + '/keys/00000000-0000-4000-8000-000000000000', settings, { method: 'PUT' })).status, 404)

  const sent = await call('/relay/' + agent + '/anthropic/v1/messages', relay, { method: 'POST', body: '{"model":"claude"}', headers: { 'anthropic-version': '2023-06-01' } })
  assert.equal(sent.status, 200)
  assert.equal(await sent.text(), 'data: done\n\n')
  assert.deepEqual(seen.at(-1), { path: '/v1/messages', key: 'sk-ant-team-9999', relayToken: false, body: '{"model":"claude"}' })
  await (await call('/relay/' + agent + '/openai/v1/responses', relay, { method: 'POST', body: '{}' })).text()
  assert.equal(seen.at(-1).key, 'Bearer sk-openai-8888')
  assert.equal((await call('/relay/' + agent + '/anthropic/v1/messages', settings, { method: 'POST', body: '{}' })).status, 401)
  assert.equal((await call('/relay/' + agent + '/anthropic/v1/files', relay, { method: 'POST', body: '{}' })).status, 400)
  assert.equal((await call('/relay/' + agent + '/xai/v1/responses', relay, { method: 'POST', body: '{}' })).status, 403, 'No xAI key')
  assert.equal((await call('/relay/' + agent + '/anthropic/v1/messages', relay)).status, 404, 'Only POST')
  assert.equal(seen.length, 2)
})
