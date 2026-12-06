import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'

export function ownerClient(origin, password = process.env.OPENBORG_PASSWORD) {
  let cookie
  async function response(path, body, status = 200, method = body === undefined ? 'GET' : 'POST') {
    const result = await fetch(origin + path, {
      method,
      headers: { origin, ...(cookie && { cookie }), ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(35000),
      redirect: 'error',
    })
    if (result.headers.has('set-cookie')) cookie = result.headers.get('set-cookie').split(';')[0]
    assert.equal(result.status, status, 'Unexpected response from ' + path)
    return result
  }
  const request = async (path, body, status) => (await response(path, body, status)).json()
  return { login: () => request('/api/login', { password }), request, response }
}

export async function waitFor(check, label, timeout = 90000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await sleep(600)
  }
  throw new Error('Timed out waiting for ' + label)
}
