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

test('an OpenAI-compatible key carries its endpoint, and may have no key at all', () => {
  const store = memoryStore()
  const ollama = store.add({ name: 'Ollama', provider: 'compatible', secret: '', endpoint: 'http://localhost:11434/v1/' })
  assert.deepEqual(store.list(), [{ id: ollama, name: 'Ollama', provider: 'compatible', ending: '', endpoint: 'http://localhost:11434/v1', today: 0 }])
  store.add({ name: 'Hosted', provider: 'compatible', secret: 'sk-hosted-1234', endpoint: 'https://models.example/v1' })
  // A key goes only over HTTPS or to this computer, and the address is a plain base URL.
  for (const endpoint of ['http://models.example/v1', 'ftp://localhost/v1', 'https://user:pass@models.example/v1', 'https://models.example/v1?key=1', 'models']) {
    assert.throws(() => store.add({ name: 'Bad', provider: 'compatible', secret: 'sk-hosted-1234', endpoint }), /endpoint|HTTPS/)
  }
  assert.throws(() => store.add({ name: 'Other', provider: 'openai', secret: '' }), /whole key/, 'Other providers need a key')
  store.change(ollama, { endpoint: 'http://127.0.0.1:11434/v1' })
  assert.equal(store.keyFor(agent, 'compatible').endpoint, 'http://127.0.0.1:11434/v1')
})

test('a compatible endpoint moves between .env and the app with the address each side uses', () => {
  const env = 'OPENBORG_COMPATIBLE_BASE_URL=http://host.docker.internal:11434/v1\nOPENBORG_COMPATIBLE_API_KEY=\n'
  assert.deepEqual(envKeys(env), [{ provider: 'compatible', secret: '', endpoint: 'http://localhost:11434/v1' }])
  const connected = connectedEnv(env + 'OPENBORG_COMPATIBLE_API_KEY=sk-local-12345\n', { address: 'http://host.docker.internal:4070', tokens: { settings: 's', relay: 'r' } })
  assert.doesNotMatch(connected, /OPENBORG_COMPATIBLE_API_KEY/, 'The key leaves .env')
  assert.match(connected, /^OPENBORG_COMPATIBLE_BASE_URL=http:\/\/host\.docker\.internal:11434\/v1$/m, 'The endpoint stays for the model list')
  // A key added in the app gives the containers its endpoint, through the Docker host, when it goes back.
  assert.equal(disconnectedEnv('OPENBORG_PASSWORD=p\n', [{ provider: 'compatible', secret: 'sk-local-12345', endpoint: 'http://localhost:11434/v1' }]),
    'OPENBORG_PASSWORD=p\nOPENBORG_COMPATIBLE_API_KEY=sk-local-12345\nOPENBORG_COMPATIBLE_BASE_URL=http://host.docker.internal:11434/v1\n')
  assert.equal(disconnectedEnv(connected, [{ provider: 'compatible', secret: '', endpoint: 'http://localhost:11434/v1' }]),
    'OPENBORG_COMPATIBLE_BASE_URL=http://host.docker.internal:11434/v1\n', 'An empty key is not written')
  // The key goes back with its own endpoint, never with another one left in .env.
  assert.equal(disconnectedEnv('OPENBORG_COMPATIBLE_BASE_URL=http://host.docker.internal:11434/v1\n', [
    { provider: 'compatible', secret: 'sk-hosted-1234', endpoint: 'https://models.example/v1' },
    { provider: 'compatible', secret: '', endpoint: 'http://localhost:11434/v1' },
  ]), 'OPENBORG_COMPATIBLE_API_KEY=sk-hosted-1234\nOPENBORG_COMPATIBLE_BASE_URL=https://models.example/v1\n')
})

test('compatible model calls go to the endpoint of the chosen key, with its key only when it has one', async t => {
  const store = memoryStore()
  const seen = []
  const endpoint = createServer((req, res) => {
    seen.push({ path: req.url, authorization: req.headers.authorization })
    req.resume().on('end', () => res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ok\n\n'))
  })
  await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + endpoint.address().port
  const keyless = store.add({ name: 'Ollama', provider: 'compatible', secret: '', endpoint: base + '/v1' })
  const keyed = store.add({ name: 'Proxy', provider: 'compatible', secret: 'sk-proxy-5555', endpoint: base + '/proxy/v1' })
  const app = createServer(keyServer(store))
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve))
  t.after(() => { app.close(); endpoint.close() })
  const call = suffix => fetch('http://127.0.0.1:' + app.address().port + '/relay/' + agent + '/compatible/' + suffix, {
    method: 'POST', body: '{}', headers: { authorization: 'Bearer ' + store.state().tokens.relay, 'content-type': 'application/json' },
  })
  assert.equal(await (await call('v1/responses')).text(), 'data: ok\n\n')
  assert.deepEqual(seen.at(-1), { path: '/v1/responses', authorization: undefined })
  store.choose(agent, keyed, true)
  await (await call('v1/responses')).text()
  assert.deepEqual(seen.at(-1), { path: '/proxy/v1/responses', authorization: 'Bearer sk-proxy-5555' })
  assert.equal((await call('v1/models')).status, 400, 'Only the route OpenBorg uses')
  store.remove(keyless)
  store.remove(keyed)
  assert.equal((await call('v1/responses')).status, 403)
  assert.equal(seen.length, 2)
})

test('the app logs each model call and stops a key at its daily limit, counting by this computer’s day', async t => {
  const files = new Map()
  const store = memoryStore(files)
  const key = store.add({ name: 'Capped', provider: 'openai', secret: 'sk-capped-0001', dailyLimit: 2 })
  assert.throws(() => store.add({ name: 'Bad', provider: 'openai', secret: 'sk-bad-00001', dailyLimit: 1.5 }), /daily limit/)
  assert.throws(() => store.add({ name: 'Bad', provider: 'openai', secret: 'sk-bad-00001', dailyLimit: -1 }), /daily limit/)
  const provider = createServer((req, res) => req.resume().on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end('{}')))
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve))
  const app = createServer(keyServer(store, { upstreams: { openai: 'http://127.0.0.1:' + provider.address().port + '/v1/responses' } }))
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve))
  t.after(() => { app.close(); provider.close() })
  const call = () => fetch('http://127.0.0.1:' + app.address().port + '/relay/' + agent + '/openai/v1/responses', {
    method: 'POST', body: '{}', headers: { authorization: 'Bearer ' + store.state().tokens.relay, 'content-type': 'application/json' },
  })
  assert.equal((await call()).status, 200)
  assert.equal((await call()).status, 200)
  const refused = await call()
  assert.equal(refused.status, 402)
  assert.match((await refused.json()).error, /daily limit of 2 requests/)
  assert.deepEqual(store.usage().map(entry => [entry.name, entry.agent, entry.provider, entry.status]),
    [['Capped', agent, 'openai', 'limit'], ['Capped', agent, 'openai', 200], ['Capped', agent, 'openai', 200]])
  assert.equal(store.list()[0].today, 2, 'A refused call does not count')
  // The log is saved encrypted with the keys, and a new day starts a new count.
  assert.equal(memoryStore(files).usage().length, 3)
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000)
  assert.equal(store.list(tomorrow)[0].today, 0)
  assert.ok(store.use(store.keyFor(agent, 'openai'), agent, tomorrow))
  // Raising the limit lets the key work again today; 0 removes it.
  store.change(key, { dailyLimit: 0 })
  assert.equal(store.list()[0].dailyLimit, undefined)
  assert.equal((await call()).status, 200)
  // A deleted key keeps its log entries, under a plain name.
  store.remove(key)
  assert.equal(store.usage()[0].name, 'Deleted key')
})

test('the usage log keeps the newest thousand calls', () => {
  const store = memoryStore()
  store.add({ name: 'Busy', provider: 'xai', secret: 'xai-key-00001' })
  const key = store.keyFor(agent, 'xai')
  for (let index = 0; index < 1005; index++) store.use(key, agent)
  assert.equal(store.state().usage.length, 1000)
  assert.equal(store.usage(2000).length, 1000)
})

test('refused calls that push counted calls out of the log do not free a key’s daily allowance', () => {
  const store = memoryStore()
  store.add({ name: 'Capped', provider: 'xai', secret: 'xai-key-00001', dailyLimit: 3 })
  const key = store.keyFor(agent, 'xai')
  for (let index = 0; index < 3; index++) assert.ok(store.use(key, agent))
  for (let index = 0; index < 1005; index++) assert.equal(store.use(key, agent), undefined)
  assert.equal(store.list()[0].today, 3)
  assert.equal(store.use(key, agent), undefined, 'Still over the limit once the counted calls left the log')
  // A limit above the log size still counts every call.
  store.change(key.id, { dailyLimit: 5000 })
  for (let index = 0; index < 1200; index++) store.use(store.keyFor(agent, 'xai'), agent)
  assert.equal(store.list()[0].today, 1203)
})
