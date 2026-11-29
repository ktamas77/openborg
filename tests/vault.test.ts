import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, verify } from 'node:crypto'
import { test } from 'node:test'
import { githubApp, githubRead, githubRequest } from '../apps/control/github.ts'
import { seal, unseal, vaultKey } from '../apps/control/vault-crypto.ts'

test('vault ciphertext binds each secret to its credential ID and kind', () => {
  const key = vaultKey(randomBytes(32).toString('hex'))!
  const first = seal(key, 'a', 'secure_note', 'example secret ✓')
  const second = seal(key, 'a', 'secure_note', 'example secret ✓')
  assert.notDeepEqual(first, second)
  assert.equal(unseal(key, 'a', 'secure_note', first), 'example secret ✓')
  assert.throws(() => unseal(key, 'b', 'secure_note', first))
  assert.throws(() => unseal(key, 'a', 'api_key', first))
  first[25] ^= 1
  assert.throws(() => unseal(key, 'a', 'secure_note', first))
  assert.throws(() => vaultKey('not-a-valid-key'))
})

test('GitHub signs an App JWT, requests only the granted repository, and keeps tokens out of observations', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const app = githubApp.parse({
    clientId: 'example-client', installationId: '1234', repositories: ['Example/Docs'],
    privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  })
  const args = githubRequest.parse({
    connection: 'b64e015f-3ebe-4766-bf6f-a1918ac11261', repository: 'Example/Docs', operation: 'issues',
  })
  let count = 0
  const send: typeof fetch = async (url, init) => {
    count++
    assert.equal(init?.redirect, 'error')
    const auth = new Headers(init?.headers).get('authorization')
    if (count === 1) {
      assert.equal(url, 'https://api.github.com/app/installations/1234/access_tokens')
      assert.deepEqual(JSON.parse(String(init?.body)), { repositories: ['docs'], permissions: { issues: 'read' } })
      const [header, claims, signature] = auth!.slice(7).split('.')
      assert.equal(JSON.parse(Buffer.from(claims, 'base64url').toString()).iss, 'example-client')
      assert.ok(verify('RSA-SHA256', Buffer.from(header + '.' + claims), publicKey, Buffer.from(signature, 'base64url')))
      return Response.json({ token: 'test-installation-token' })
    }
    assert.equal(url, 'https://api.github.com/repos/example/docs/issues?state=open&per_page=15')
    assert.equal(auth, 'Bearer test-installation-token')
    return Response.json([
      { number: 12, title: 'Docs issue', html_url: 'https://github.com/example/docs/issues/12', updated_at: '2026-11-29', body: 'private body' },
      { number: 14, title: 'Pull Request', html_url: 'https://github.com/example/docs/pull/14', updated_at: '2026-11-29', pull_request: {} },
    ])
  }
  const signal = new AbortController().signal
  await assert.rejects(githubRead(app, { ...args, repository: 'example/private' }, signal, send), /outside/)
  assert.equal(count, 0)
  const result = await githubRead(app, args, signal, send)
  assert.deepEqual(JSON.parse(result).map((item: { number: number }) => item.number), [12])
  assert.doesNotMatch(result, /test-installation-token|private body/)
})

test('GitHub pull tracking requests a single number and distinguishes a merge from a closure', async () => {
  const app = githubApp.parse({
    clientId: 'fixture', installationId: '9876', repositories: ['Example/Docs'],
    privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }),
  })
  const fields = { connection: 'b64e015f-3ebe-4766-bf6f-a1918ac11261', repository: 'Example/Docs', operation: 'track_pull_request' }
  assert.equal(githubRequest.safeParse(fields).success, false)
  assert.equal(githubRequest.safeParse({ ...fields, number: -1 }).success, false)
  const args = githubRequest.parse({ ...fields, number: 42 })
  const signal = AbortSignal.timeout(2000)
  for (const merged of [false, true]) {
    const send: typeof fetch = async (url, init) => {
      assert.equal(init?.redirect, 'error')
      if (String(url).endsWith('/access_tokens')) {
        assert.deepEqual(JSON.parse(String(init?.body)), { repositories: ['docs'], permissions: { pull_requests: 'read' } })
        return Response.json({ token: 'one-repository-fixture-token' })
      }
      assert.equal(url, 'https://api.github.com/repos/example/docs/pulls/42')
      return Response.json({
        number: 42, title: 'Fix docs', state: 'closed', merged, body: 'private body',
        html_url: 'https://wrong.example/', body_token: 'one-repository-fixture-token',
      })
    }
    assert.deepEqual(JSON.parse(await githubRead(app, args, signal, send)), {
      number: 42, title: 'Fix docs', status: merged ? 'merged' : 'closed',
    })
  }
})

test('Doppler resolves only the configured secret through its authenticated endpoint', async () => {
  const { dopplerReference, resolveDoppler } = await import('../apps/control/doppler.ts')
  const reference = dopplerReference.parse({ token: 'dp.st.readonlyexample', project: 'openborg', config: 'prod', secret: 'APP_KEY' })
  const signal = new AbortController().signal
  const send: typeof fetch = async (url, init) => {
    assert.equal(String(url), 'https://api.doppler.com/v3/configs/config/secret?project=openborg&config=prod&name=APP_KEY')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer dp.st.readonlyexample')
    assert.equal(init?.redirect, 'error')
    return Response.json({ name: 'APP_KEY', value: { raw: 'reference', computed: 'resolved value' } })
  }
  assert.equal(await resolveDoppler(reference, signal, send), 'resolved value')
  await assert.rejects(resolveDoppler(reference, signal, async () => Response.json({ name: 'OTHER_KEY', value: { computed: 'value' } })), /different/)
})

test('Slack notification scopes the channel, waits on 429, and sends plain status text', async () => {
  const { SlackRateLimit, slackConnection, slackNotify } = await import('../apps/control/slack.ts')
  const connection = slackConnection.parse({ token: 'xoxb-playback-fixture', channels: ['C0123456789'], notifications: true })
  const signal = new AbortController().signal
  let called = false
  const send: typeof fetch = async (url, init) => {
    called = true
    assert.equal(String(url), 'https://slack.com/api/chat.postMessage')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer xoxb-playback-fixture')
    assert.deepEqual(JSON.parse(String(init?.body)), {
      channel: 'C0123456789', text: 'Run completed.', mrkdwn: false, link_names: false,
      unfurl_links: false, unfurl_media: false,
    })
    return new Response(null, { status: 429, headers: { 'retry-after': '15' } })
  }
  await assert.rejects(slackNotify(connection, 'C9876543210', 'Run completed.', signal, send), /outside/)
  assert.equal(called, false)
  await assert.rejects(slackNotify(connection, 'C0123456789', 'Run completed.', signal, send),
    failure => failure instanceof SlackRateLimit && failure.seconds === 15)
  assert.equal(called, true)
})

test('Slack connection testing resolves the current Doppler token without reading or writing a channel', async () => {
  const { slackConnection, testSlackConnection } = await import('../apps/control/slack.ts')
  const connection = slackConnection.parse({
    channels: ['C0123456789'],
    doppler: { token: 'dp.st.readonlyexample', project: 'openborg', config: 'pilot', secret: 'SLACK_TOKEN' },
  })
  const signal = AbortSignal.timeout(1000)
  let token = 'xoxb-pilot-old-example'
  const requests: string[] = []
  const send: typeof fetch = async (url, init) => {
    const destination = new URL(String(url))
    if (destination.hostname === 'api.doppler.com') {
      assert.equal(destination.searchParams.get('name'), 'SLACK_TOKEN')
      return Response.json({ name: 'SLACK_TOKEN', value: { computed: token } })
    }
    assert.equal(destination.href, 'https://slack.com/api/auth.test')
    assert.equal(init?.method, 'POST')
    assert.equal(init?.body, '{}')
    assert.equal(init?.redirect, 'error')
    requests.push(new Headers(init?.headers).get('authorization') ?? '')
    return Response.json({ ok: token.includes('-old-'), team_id: 'T0123456789' })
  }
  assert.equal(await testSlackConnection(connection, signal, send), undefined)
  token = 'xoxb-pilot-new-example'
  await assert.rejects(testSlackConnection(connection, signal, send), /rejected/)
  assert.deepEqual(requests, ['Bearer xoxb-pilot-old-example', 'Bearer xoxb-pilot-new-example'])
})

test('Slack attachments stay on the Slack file host and retain their byte content', async () => {
  const { downloadSlackAttachment, slackConnection } = await import('../apps/control/slack.ts')
  const connection = slackConnection.parse({ token: 'xoxb-attachment-fixture-token', channels: ['C0123456789'] })
  const signal = AbortSignal.timeout(1000)
  const bytes = Uint8Array.of(0, 137, 80, 255)
  let destination = 'https://files.slack.com/files-pri/T0123456789-F0123456789/download/fixture.png'
  let downloads = 0
  const send = (async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('files.info')) {
      assert.equal(url.searchParams.get('file'), 'F0123456789')
      return Response.json({ ok: true, file: {
        id: 'F0123456789', name: '../fixture.png', size: bytes.length, url_private_download: destination,
      } })
    }
    downloads++
    assert.equal(url.origin, 'https://files.slack.com')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer xoxb-attachment-fixture-token')
    assert.equal(init?.redirect, 'error')
    return new Response(bytes)
  }) as typeof fetch
  const file = await downloadSlackAttachment(connection, 'C0123456789', 'F0123456789', signal, send)
  assert.equal(file.filename, 'slack-F0123456789-.._fixture.png')
  assert.deepEqual([...Buffer.from(file.data, 'base64')], [...bytes])
  destination = 'https://untrusted.example/files-pri/token-destination'
  await assert.rejects(downloadSlackAttachment(connection, 'C0123456789', 'F0123456789', signal, send), /Unrecognized/)
  assert.equal(downloads, 1)
})

test('Slack file upload sends authorized bytes to the reservation and completes only in the selected thread', async () => {
  const { slackConnection, uploadSlackAttachment } = await import('../apps/control/slack.ts')
  const connection = slackConnection.parse({
    channels: ['C0123456789'],
    doppler: { token: 'dp.st.attachment-fixture', project: 'openborg', config: 'prod', secret: 'SLACK_TOKEN' },
  })
  const calls: string[] = []
  let failAt: string | undefined
  const data = Buffer.from('fixture image content')
  const send = (async (input, init) => {
    const url = new URL(String(input))
    calls.push(url.pathname)
    assert.equal(init?.redirect, 'error')
    if (url.hostname === 'api.doppler.com') {
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer dp.st.attachment-fixture')
      assert.equal(url.searchParams.get('name'), 'SLACK_TOKEN')
      if (failAt === 'credential') throw new Error('Doppler unavailable')
      return Response.json({ name: 'SLACK_TOKEN', value: { computed: 'xoxb-attachment-fixture-token' } })
    }
    if (url.hostname !== 'files.slack.com') {
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer xoxb-attachment-fixture-token')
    }
    if (url.pathname.endsWith('getUploadURLExternal') && failAt === 'reserve') throw new Error('Network unavailable')
    if (url.pathname.endsWith('completeUploadExternal') && failAt === 'complete') throw new Error('Network unavailable')
    if (url.pathname.endsWith('completeUploadExternal') && failAt === 'rejected') return Response.json({ ok: false, error: 'invalid_auth' })
    if (url.pathname.endsWith('completeUploadExternal') && failAt === 'internal') return Response.json({ ok: false, error: 'internal_error' })
    if (url.pathname.endsWith('getUploadURLExternal')) {
      assert.equal(new Headers(init?.headers).get('content-type'), 'application/x-www-form-urlencoded')
      assert.deepEqual(Object.fromEntries(new URLSearchParams(String(init?.body))), { filename: 'fixture.png', length: String(data.length) })
      return Response.json({ ok: true, upload_url: 'https://files.slack.com/upload/v1/token', file_id: 'F0123456789' })
    }
    if (url.hostname === 'files.slack.com') {
      if (failAt === 'transfer') throw new Error('Connection lost')
      assert.equal(new Headers(init?.headers).get('authorization'), null)
      assert.deepEqual(Buffer.from(init?.body as Uint8Array), data)
      return new Response('ok')
    }
    assert.deepEqual(JSON.parse(String(init?.body)), {
      files: [{ id: 'F0123456789', title: 'fixture.png' }], channel_id: 'C0123456789', thread_ts: '1795950000.000001',
    })
    return Response.json({ ok: true })
  }) as typeof fetch
  const upload = () => uploadSlackAttachment(connection, 'C0123456789', '1795950000.000001',
    'fixture.png', data, AbortSignal.timeout(1000), send)
  assert.equal(await upload(), 'sent')
  const complete = '/api/files.completeUploadExternal'
  assert.deepEqual(calls, ['/v3/configs/config/secret', '/api/files.getUploadURLExternal', '/upload/v1/token', complete])
  for (const stage of ['credential', 'reserve', 'transfer']) {
    calls.length = 0
    failAt = stage
    assert.equal(await upload(), 'failed')
    assert.ok(!calls.includes(complete))
  }
  failAt = 'rejected'
  assert.equal(await upload(), 'failed')
  for (const stage of ['complete', 'internal']) {
    failAt = stage
    assert.equal(await upload(), 'uncertain')
  }
})
