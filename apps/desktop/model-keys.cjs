'use strict'

const { randomBytes, randomUUID, timingSafeEqual } = require('node:crypto')
const http = require('node:http')
const https = require('node:https')
const { pipeline } = require('node:stream/promises')

// The desktop app keeps model keys for an OpenBorg in Docker on its own computer, as OpenBorg Cloud does for the
// machines it runs. OpenBorg lists the keys and stores each agent's choice through the settings routes, and sends its
// model calls through the relay, which adds the key. The secrets never leave this app except to the provider.

const providers = {
  anthropic: { name: 'Anthropic', env: 'ANTHROPIC_API_KEY', url: 'https://api.anthropic.com/v1/messages', suffix: 'v1/messages' },
  openai: { name: 'OpenAI', env: 'OPENAI_API_KEY', url: 'https://api.openai.com/v1/responses', suffix: 'v1/responses' },
  xai: { name: 'xAI', env: 'XAI_API_KEY', url: 'https://api.x.ai/v1/responses', suffix: 'v1/responses' },
  openrouter: { name: 'OpenRouter', env: 'OPENROUTER_API_KEY', url: 'https://openrouter.ai/api/v1/responses', suffix: 'v1/responses' },
  gemini: { name: 'Gemini', env: 'GEMINI_API_KEY' },
  // An OpenAI-compatible endpoint, such as Ollama. Each key carries the endpoint its calls go to.
  compatible: { name: 'OpenAI-compatible', env: 'OPENBORG_COMPATIBLE_API_KEY', suffix: 'v1/responses' },
}
const loopback = new Set(['localhost', '127.0.0.1', '[::1]'])
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
// What OpenBorg reads from .env to reach the key manager, and what the desktop app puts there.
const managerVariables = ['OPENBORG_CLOUD_SETTINGS', 'OPENBORG_SETTINGS_TOKEN', 'OPENBORG_CLOUD_RELAY', 'OPENBORG_RELAY_TOKEN', 'OPENBORG_KEY_MANAGER']

// The usage log keeps the newest calls only.
const usageEntries = 1000
// A day on this computer's clock, the unit of a daily limit.
const dayOf = date => date.getFullYear() + '-' + (date.getMonth() + 1) + '-' + date.getDate()

function emptyState() {
  return { keys: [], bindings: {}, usage: [], counts: {}, tokens: { settings: randomBytes(32).toString('hex'), relay: randomBytes(32).toString('hex') } }
}

// The state lives in one file, encrypted with the operating system's keychain (Electron's safeStorage).
function openStore(file, { read, write, encrypt, decrypt }) {
  let state
  try {
    state = JSON.parse(decrypt(read(file)))
    state.usage ??= []
    state.counts ??= {}
  } catch (failure) {
    if (failure?.code !== 'ENOENT') throw new Error('The model keys could not be read. ' + (failure?.message ?? ''))
    state = emptyState()
  }
  const save = () => write(file, encrypt(JSON.stringify(state)))
  const trim = () => { if (state.usage.length > usageEntries) state.usage.splice(0, state.usage.length - usageEntries) }
  // Calls sent to the provider today, by this computer's clock. Refused calls do not count.
  const usedToday = (id, now) => state.counts[id]?.day === dayOf(now) ? state.counts[id].count : 0
  const find = id => state.keys.find(key => key.id === id)
  return {
    state: () => state,
    // What the window shows: never a whole secret.
    list: (now = new Date()) => state.keys.map(({ id, name, provider, secret, endpoint, dailyLimit }) => ({
      id, name, provider, ending: secret.slice(-4), ...endpoint && { endpoint }, ...dailyLimit && { dailyLimit }, today: usedToday(id, now),
    })),
    add({ name, provider, secret, endpoint, dailyLimit }) {
      const key = { id: randomUUID(), ...checked({ name, provider, secret, endpoint, dailyLimit }) }
      state.keys.push(key)
      save()
      return key.id
    },
    change(id, changes) {
      const key = find(id)
      if (!key) throw new Error('This key is no longer there.')
      // An empty field keeps what the key had. A daily limit of 0 removes the limit.
      const next = checked({ ...key, ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value || value === 0)) })
      for (const field of ['dailyLimit', 'endpoint']) delete key[field]
      Object.assign(key, next)
      save()
    },
    // A model call with this key: refused when the key reached its daily limit, otherwise counted and logged. The
    // caller sets the outcome and saves it with done().
    use(key, agent, now = new Date()) {
      if (key.dailyLimit && usedToday(key.id, now) >= key.dailyLimit) {
        state.usage.push({ at: now.toISOString(), key: key.id, agent, provider: key.provider, status: 'limit' })
        trim()
        return undefined
      }
      // The count lives apart from the log, so trimming the log never frees a key's allowance.
      const day = dayOf(now)
      state.counts[key.id] = { day, count: (state.counts[key.id]?.day === day ? state.counts[key.id].count : 0) + 1 }
      const entry = { at: now.toISOString(), key: key.id, agent, provider: key.provider, status: 'sent' }
      state.usage.push(entry)
      trim()
      return entry
    },
    done: () => save(),
    // The newest calls first, with the name of the key at the time of reading.
    usage: (count = 50) => state.usage.slice(-count).reverse().map(entry => ({ ...entry, name: find(entry.key)?.name ?? 'Deleted key' })),
    set(setting, value) {
      state[setting] = value
      save()
    },
    remove(id) {
      state.keys = state.keys.filter(key => key.id !== id)
      delete state.counts[id]
      for (const choices of Object.values(state.bindings)) {
        for (const [provider, key] of Object.entries(choices)) if (key === id) delete choices[provider]
      }
      save()
    },
    choose(agent, id, chosen) {
      const key = find(id)
      if (!key) return false
      const choices = state.bindings[agent] ??= {}
      if (chosen) choices[key.provider] = id
      else if (choices[key.provider] === id) delete choices[key.provider]
      save()
      return true
    },
    // The key an agent's model call uses: the one chosen for it, or else the provider's first key.
    keyFor(agent, provider) {
      const chosen = find(state.bindings[agent]?.[provider])
      return chosen ?? state.keys.find(key => key.provider === provider)
    },
    connect(installation) {
      state.installation = installation
      save()
    },
    disconnect() {
      delete state.installation
      save()
    },
  }
}

function checked({ name, provider, secret, endpoint, dailyLimit }) {
  const limit = dailyLimit === undefined || dailyLimit === '' || dailyLimit === null ? undefined : Number(dailyLimit)
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 0 || limit > 1_000_000)) throw new Error('Enter a daily limit of up to 1,000,000 requests, or leave it empty.')
  const daily = limit ? { dailyLimit: limit } : {}
  if (!Object.hasOwn(providers, provider)) throw new Error('Choose a provider.')
  name = String(name ?? '').trim()
  secret = String(secret ?? '').trim()
  if (!name || name.length > 120) throw new Error('Give the key a name of up to 120 characters.')
  // An endpoint such as a local Ollama may need no key.
  const optional = provider === 'compatible' && !secret
  if (!optional && (secret.length < 8 || secret.length > 1000 || /\s/.test(secret))) throw new Error('Paste the whole key, without spaces.')
  if (provider !== 'compatible') return { name, provider, secret, ...daily }
  return { name, provider, secret, endpoint: compatibleEndpoint(endpoint, secret), ...daily }
}

// The base URL of an OpenAI-compatible endpoint, such as http://localhost:11434/v1. A key goes only over HTTPS, or to
// this computer.
function compatibleEndpoint(input, secret) {
  const url = URL.parse(String(input ?? '').trim())
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Enter the endpoint address, such as http://localhost:11434/v1.')
  }
  if (secret && url.protocol === 'http:' && !loopback.has(url.hostname)) throw new Error('Use an HTTPS endpoint for a key, or one on this computer.')
  return url.href.replace(/\/$/, '')
}

const envValue = (text, name) => text.split(/\r?\n/).findLast(entry => new RegExp('^\\s*' + name + '\\s*=').test(entry))
  ?.replace(/^[^=]*=\s*/, '').trim().replace(/^(['"])(.*)\1$/, '$2')

// The provider keys in an installation's .env file. A compatible endpoint the containers reach on the Docker host is on
// this computer, where the app calls it.
function envKeys(text) {
  const found = []
  for (const [provider, { env }] of Object.entries(providers)) {
    const secret = envValue(text, env)
    if (provider === 'compatible') {
      const endpoint = envValue(text, 'OPENBORG_COMPATIBLE_BASE_URL')?.replace(/^(https?:\/\/)host\.docker\.internal(?=[:/]|$)/, '$1localhost')
      if (endpoint && URL.canParse(endpoint)) found.push({ provider, secret: secret ?? '', endpoint })
    } else if (secret) found.push({ provider, secret })
  }
  return found
}

const managedNote = '# The OpenBorg desktop app keeps the model keys.'
const withoutVariables = (text, names) => text.split(/\r?\n/)
  .filter(line => !line.startsWith(managedNote) && !names.some(name => new RegExp('^\\s*' + name + '\\s*=').test(line)))
  .join('\n').replace(/\n*$/, '\n').replace(/^\n$/, '')

// The .env that hands an installation's keys to this app: the provider keys out, the way to reach the app in.
// The settings that send an installation's key lookups and model calls to this app.
const managerEnv = ({ address, tokens }) => ({
  OPENBORG_KEY_MANAGER: 'desktop',
  OPENBORG_CLOUD_SETTINGS: address + '/settings',
  OPENBORG_SETTINGS_TOKEN: tokens.settings,
  OPENBORG_CLOUD_RELAY: address + '/relay',
  OPENBORG_RELAY_TOKEN: tokens.relay,
})

function connectedEnv(text, manager) {
  const rest = withoutVariables(text, [...Object.values(providers).map(provider => provider.env), ...managerVariables])
  return rest + [
    managedNote + ' Disconnect in OpenBorg → Key vault to put them back here.',
    ...Object.entries(managerEnv(manager)).map(([name, value]) => name + '=' + value),
  ].join('\n') + '\n'
}

// The .env of an installation that keeps its own keys again: the first key of each provider goes back.
function disconnectedEnv(text, keys) {
  let rest = withoutVariables(text, [...Object.values(providers).map(provider => provider.env), ...managerVariables])
  const first = Object.entries(providers).filter(([provider]) => provider !== 'compatible')
    .map(([provider, { env }]) => [env, keys.find(key => key.provider === provider)]).filter(([, key]) => key)
  const lines = first.map(([env, key]) => env + '=' + key.secret)
  // A compatible key goes back only with its own endpoint, so it never reaches another one. The containers reach an
  // endpoint on this computer through the Docker host.
  const compatible = keys.find(key => key.provider === 'compatible')
  if (compatible) {
    rest = withoutVariables(rest, ['OPENBORG_COMPATIBLE_BASE_URL'])
    if (compatible.secret) lines.push('OPENBORG_COMPATIBLE_API_KEY=' + compatible.secret)
    lines.push('OPENBORG_COMPATIBLE_BASE_URL=' + compatible.endpoint.replace(/^(https?:\/\/)(localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/, '$1host.docker.internal'))
  }
  return rest + lines.join('\n') + (lines.length ? '\n' : '')
}

// Where a model call goes. Only the routes OpenBorg uses, so the relay is not a general way out.
function destination(provider, suffix, upstreams = {}, key) {
  if (provider === 'compatible') return suffix === 'v1/responses' && key?.endpoint ? new URL(key.endpoint + '/responses') : undefined
  if (provider === 'gemini' && /^v1(?:beta)?\/models\/[a-zA-Z0-9_.-]+:streamGenerateContent\?alt=sse$/.test(suffix)) {
    return new URL((upstreams.gemini ?? 'https://generativelanguage.googleapis.com') + '/' + suffix)
  }
  const target = providers[provider]
  if (target?.url && suffix === target.suffix) return new URL(upstreams[provider] ?? target.url)
}

const sameToken = (header, token) => {
  const given = Buffer.from(String(header ?? ''))
  const wanted = Buffer.from('Bearer ' + token)
  return given.length === wanted.length && timingSafeEqual(given, wanted)
}

function reply(res, status, body) {
  if (res.headersSent) return res.destroy()
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
}

// The routes OpenBorg calls: /settings/<agent>/keys[/<key>] and /relay/<agent>/<provider>/<path>.
function keyServer(store, { send, upstreams = {} } = {}) {
  let active = 0
  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://desktop')
    const parts = url.pathname.split('/').filter(Boolean)
    const { tokens } = store.state()
    if (parts[0] === 'settings' && parts[2] === 'keys' && uuid.test(parts[1] ?? '') && parts.length <= 4) {
      if (!sameToken(req.headers.authorization, tokens.settings)) return reply(res, 401, { error: 'Not allowed' })
      const [, agent, , key] = parts
      if (!key && req.method === 'GET') {
        const chosen = store.state().bindings[agent] ?? {}
        return reply(res, 200, store.list().map(({ id, name, provider }) => ({ id, name, provider, selected: chosen[provider] === id })))
      }
      if (key && uuid.test(key) && ['PUT', 'DELETE'].includes(req.method)) {
        return store.choose(agent, key, req.method === 'PUT') ? reply(res, 200, { ok: true }) : reply(res, 404, { error: 'This key is no longer there' })
      }
      return reply(res, 404, { error: 'Unknown route' })
    }
    const relayed = /^\/relay\/([0-9a-f-]{36})\/([a-z]+)\/(.+)$/.exec(url.pathname)
    if (!relayed || req.method !== 'POST' || !uuid.test(relayed[1])) return reply(res, 404, { error: 'Unknown route' })
    if (!sameToken(req.headers.authorization, tokens.relay)) return reply(res, 401, { error: 'Not allowed' })
    const [, agent, provider, path] = relayed
    if (!Object.hasOwn(providers, provider) || !destination(provider, path + url.search, upstreams, { endpoint: 'http://localhost' })) {
      return reply(res, 400, { error: 'Unsupported provider endpoint' })
    }
    const key = store.keyFor(agent, provider)
    if (!key) return reply(res, 403, { error: 'Add a ' + providers[provider].name + ' key in the OpenBorg desktop app.' })
    const upstream = destination(provider, path + url.search, upstreams, key)
    if (active >= 16) return reply(res, 429, { error: 'Too many model calls at once. Try again.' })
    const entry = store.use(key, agent)
    if (!entry) {
      store.done()
      return reply(res, 402, { error: 'This key reached its daily limit of ' + key.dailyLimit + ' requests in the OpenBorg desktop app.' })
    }
    active++
    try {
      await new Promise((resolve, reject) => {
        const headers = {
          'content-type': req.headers['content-type'] ?? 'application/json', accept: req.headers.accept ?? 'application/json',
          ...req.headers['content-length'] && { 'content-length': req.headers['content-length'] },
          ...provider === 'anthropic' ? { 'x-api-key': key.secret, 'anthropic-version': req.headers['anthropic-version'] ?? '2023-06-01',
            ...req.headers['anthropic-beta'] && { 'anthropic-beta': req.headers['anthropic-beta'] } }
            : provider === 'gemini' ? { 'x-goog-api-key': key.secret } : key.secret ? { authorization: 'Bearer ' + key.secret } : {},
        }
        const call = (send ?? (upstream.protocol === 'http:' ? http.request : https.request))(upstream, { method: 'POST', headers }, response => {
          entry.status = response.statusCode ?? 502
          res.writeHead(response.statusCode ?? 502, {
            'content-type': response.headers['content-type'] ?? 'application/json', 'cache-control': 'no-store',
            ...response.headers['request-id'] && { 'request-id': response.headers['request-id'] },
          })
          pipeline(response, res).then(resolve, reject)
        })
        call.once('error', reject)
        res.once('close', () => call.destroy())
        req.pipe(call)
      })
    } catch {
      if (entry.status === 'sent') entry.status = 'unreachable'
      reply(res, 502, { error: 'The model provider could not be reached.' })
    } finally {
      active--
      store.done()
    }
  }
}

module.exports = { managerEnv, connectedEnv, destination, disconnectedEnv, envKeys, keyServer, openStore, providers }
