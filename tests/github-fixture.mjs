import assert from 'node:assert/strict'

const fetchFromNetwork = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input))
  if (url.origin !== 'https://api.github.com') return fetchFromNetwork(input, init)
  if (url.pathname === '/app/installations/9876/access_tokens') {
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'error')
    assert.deepEqual(JSON.parse(init.body), { repositories: ['openborg-fixture'], permissions: { pull_requests: 'read' } })
    return Response.json({ token: 'fixture-pull-token' })
  }
  if (url.pathname === '/repos/example/openborg-fixture/pulls/42') {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-pull-token')
    const merged = process.env.OPENBORG_TEST_GITHUB_STATE === 'merged'
    return Response.json({ number: 42, title: 'Tidy agent routines', state: merged ? 'closed' : 'open', merged })
  }
  return fetchFromNetwork(input, init)
}
