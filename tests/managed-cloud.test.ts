import assert from 'node:assert/strict'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { runClaude } from '../apps/control/claude.ts'
import { runGemini } from '../apps/control/gemini.ts'
import { keyManager, managedRelay, relayFailure, managedSettings, relayRoute, sharedKeys, SharedKeysError } from '../apps/control/managed-cloud.ts'
import type { ModelTurn } from '../apps/control/model-tools.ts'
import { runCompatible, runOpenAI, runOpenRouter, runXAI } from '../apps/control/openai.ts'

const agent = '7a0c4a3e-5b8e-4a59-9d0e-2a0a39f0b6c1'
const key = '0d6f2f8e-3c1b-4a7e-8f53-6d0c7e1b2a94'

test('OpenBorg Cloud settings stay off unless both the URL and the token are set', () => {
  assert.equal(managedRelay({}), undefined)
  assert.equal(managedSettings({ OPENBORG_CLOUD_SETTINGS: '', OPENBORG_SETTINGS_TOKEN: ' ' }), undefined)
  assert.deepEqual(managedRelay({ OPENBORG_CLOUD_RELAY: 'https://relay.example/relay/m1/', OPENBORG_RELAY_TOKEN: 'run-token' }),
    { base: 'https://relay.example/relay/m1', key: 'run-token' })
  assert.deepEqual(managedSettings({ OPENBORG_CLOUD_SETTINGS: 'https://cloud.example/api/machines/m1/bots', OPENBORG_SETTINGS_TOKEN: 'settings-token' }),
    { base: 'https://cloud.example/api/machines/m1/bots', key: 'settings-token' })
  assert.throws(() => managedRelay({ OPENBORG_CLOUD_RELAY: 'https://relay.example/relay/m1' }), /Set both OPENBORG_CLOUD_RELAY and OPENBORG_RELAY_TOKEN/)
  // The desktop app listens on the Docker host, over HTTP that does not leave the computer.
  assert.deepEqual(managedRelay({ OPENBORG_CLOUD_RELAY: 'http://host.docker.internal:4070/relay', OPENBORG_RELAY_TOKEN: 'run-token' }),
    { base: 'http://host.docker.internal:4070/relay', key: 'run-token' })
  assert.throws(() => managedRelay({ OPENBORG_CLOUD_RELAY: 'http://host.docker.internal.example/relay', OPENBORG_RELAY_TOKEN: 't' }), /HTTPS/)
  assert.equal(keyManager({ OPENBORG_KEY_MANAGER: 'desktop' }), 'desktop')
  assert.equal(keyManager({}), 'cloud')
  // A closed desktop app or a missing key says what to do; any other provider failure keeps its usual message.
  const desktop = { OPENBORG_KEY_MANAGER: 'desktop' }
  assert.equal(relayFailure({ unreachable: true }, 'Anthropic', desktop), 'Open the OpenBorg desktop app. It keeps the model keys for this OpenBorg.')
  assert.equal(relayFailure({ unreachable: false, status: 403 }, 'xAI', desktop), 'Add an xAI key in the OpenBorg desktop app: OpenBorg → Model keys.')
  assert.equal(relayFailure({ unreachable: false, status: 403 }, 'Gemini', {}), 'Choose a shared Gemini key for this agent in its model settings.')
  assert.match(relayFailure({ unreachable: true }, 'OpenAI', {}) ?? '', /OpenBorg Cloud could not be reached/)
  assert.equal(relayFailure({ unreachable: false, status: 401 }, 'Anthropic', desktop), undefined)
  assert.equal(relayFailure({ unreachable: false, status: 402 }, 'OpenAI', desktop),
    'This OpenAI key reached its daily request limit. Raise it in the OpenBorg desktop app: OpenBorg → Model keys.')
  assert.equal(relayFailure({ unreachable: false, status: 402 }, 'OpenAI', {}), undefined, 'OpenBorg Cloud words its own limits')
  assert.throws(() => managedSettings({ OPENBORG_SETTINGS_TOKEN: 'settings-token' }), /Set both/)
  for (const url of ['http://relay.example/relay', 'https://user:pass@relay.example/', 'https://relay.example/?key=1', 'file:///tmp/relay', 'relay']) {
    assert.throws(() => managedRelay({ OPENBORG_CLOUD_RELAY: url, OPENBORG_RELAY_TOKEN: 'run-token' }), /HTTPS URL/)
  }
  assert.equal(managedRelay({ OPENBORG_CLOUD_RELAY: 'http://127.0.0.1:9000/relay', OPENBORG_RELAY_TOKEN: 'run-token' })?.base, 'http://127.0.0.1:9000/relay')
  assert.equal(relayRoute(undefined, agent, 'openai'), undefined)
  assert.deepEqual(relayRoute({ base: 'https://relay.example/relay/m1', key: 't' }, agent, 'gemini'),
    { base: 'https://relay.example/relay/m1/' + agent + '/gemini', key: 't' })
})

test('shared keys are read and changed with the settings token, and cloud failures never look like a sign-out', async () => {
  const settings = { base: 'https://cloud.example/api/machines/m1/bots', key: 'settings-token' }
  const calls: { url: string; method?: string; authorization?: string; redirect?: string }[] = []
  const reply = (status: number, body: unknown) => (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method, authorization: (init?.headers as Record<string, string> | undefined)?.authorization, redirect: init?.redirect })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  const listed = [{ id: key, name: 'Team key', provider: 'anthropic', selected: true }]
  assert.deepEqual(await sharedKeys(settings, agent, undefined, reply(200, listed)), listed)
  assert.deepEqual(await sharedKeys(settings, agent, { key, remove: false }, reply(200, { ok: true })), { saved: true })
  assert.deepEqual(await sharedKeys(settings, agent, { key, remove: true }, reply(200, { ok: true })), { saved: true })
  assert.deepEqual(calls, [
    { url: settings.base + '/' + agent + '/keys', method: 'GET', authorization: 'Bearer settings-token', redirect: 'error' },
    { url: settings.base + '/' + agent + '/keys/' + key, method: 'PUT', authorization: 'Bearer settings-token', redirect: 'error' },
    { url: settings.base + '/' + agent + '/keys/' + key, method: 'DELETE', authorization: 'Bearer settings-token', redirect: 'error' },
  ])
  const failure = (status: number) => ({ name: 'SharedKeysError', status }) as Partial<SharedKeysError>
  await assert.rejects(sharedKeys(settings, agent, undefined, reply(401, { message: 'Unauthorized' })), failure(502))
  await assert.rejects(sharedKeys(settings, agent, undefined, reply(200, [{ id: 'not-a-key' }])), failure(502))
  await assert.rejects(sharedKeys(settings, agent, { key, remove: false }, reply(404, {})), failure(404))
  await assert.rejects(sharedKeys(settings, agent, undefined, (async () => { throw new TypeError('fetch failed') }) as typeof fetch), failure(502))
})

test('every provider sends its calls through the cloud relay with the relay token and never a local key', async () => {
  const seen: { url: string; headers: IncomingHttpHeaders }[] = []
  const server = createServer((request, response) => {
    seen.push({ url: request.url ?? '', headers: request.headers })
    request.resume()
    response.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"fixture"}}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const relay = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/relay/m1'
  const saved = { ...process.env }
  Object.assign(process.env, {
    ANTHROPIC_API_KEY: 'local-anthropic', OPENAI_API_KEY: 'local-openai', XAI_API_KEY: 'local-xai', GEMINI_API_KEY: 'local-gemini',
    OPENROUTER_API_KEY: 'local-openrouter', OPENBORG_COMPATIBLE_API_KEY: 'local-compatible', OPENBORG_COMPATIBLE_BASE_URL: 'https://compatible.invalid/v1',
  })
  try {
    const runners = { anthropic: runClaude, openai: runOpenAI, xai: runXAI, gemini: runGemini, openrouter: runOpenRouter, compatible: runCompatible } as const
    for (const [provider, run] of Object.entries(runners)) {
      const turn: ModelTurn = {
        model: 'fixture-model', maxTurns: 1, instructions: '', history: [{ role: 'user', content: 'Hello' }],
        cloud: relayRoute({ base: relay, key: 'relay-token' }, agent, provider as keyof typeof runners),
        signal: AbortSignal.timeout(10_000), output: () => {}, tool: async () => ({}), beginCall: async () => {}, reportUsage: async () => {},
      }
      await assert.rejects((run as (turn: ModelTurn) => Promise<void>)(turn))
    }
    const prefix = '/relay/m1/' + agent
    assert.deepEqual(seen.map(({ url }) => url), [
      prefix + '/anthropic/v1/messages', prefix + '/openai/v1/responses', prefix + '/xai/v1/responses',
      prefix + '/gemini/v1/models/fixture-model:streamGenerateContent?alt=sse',
      prefix + '/openrouter/v1/responses', prefix + '/compatible/v1/responses',
    ])
    for (const { headers } of seen) {
      assert.equal(headers.authorization, 'Bearer relay-token')
      assert.doesNotMatch(JSON.stringify(headers), /local-/)
    }
    // Without the relay, the same code keeps using the installation's own keys and endpoints.
    seen.length = 0
    Object.assign(process.env, { ANTHROPIC_BASE_URL: relay + '/own', OPENAI_BASE_URL: relay + '/own/v1' })
    const own = (model: string): ModelTurn => ({
      model, maxTurns: 1, instructions: '', history: [{ role: 'user', content: 'Hello' }],
      signal: AbortSignal.timeout(10_000), output: () => {}, tool: async () => ({}), beginCall: async () => {}, reportUsage: async () => {},
    })
    await assert.rejects(runClaude(own('fixture-model')))
    await assert.rejects(runOpenAI(own('fixture-model')))
    assert.deepEqual(seen.map(({ url, headers }) => [url, headers.authorization]), [
      ['/relay/m1/own/v1/messages', 'Bearer local-anthropic'], ['/relay/m1/own/v1/responses', 'Bearer local-openai'],
    ])
  } finally {
    process.env = saved
    server.close()
  }
})
