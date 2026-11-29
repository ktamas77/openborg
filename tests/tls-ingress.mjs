import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { ownerClient, waitFor } from './owner-client.mjs'

const origin = process.env.OPENBORG_ORIGIN
assert.equal(new URL(origin).protocol, 'https:')
await waitFor(() => fetch(origin + '/health', { signal: AbortSignal.timeout(2000) })
  .then(result => result.ok).catch(() => false), 'HTTPS ingress', 15000)
assert.equal((await fetch(origin + '/')).headers.get('x-robots-tag'), 'noindex, nofollow')
const { request, response } = ownerClient(origin)
const login = await response('/api/login', { password: process.env.OPENBORG_PASSWORD })
const session = login.headers.get('set-cookie')
assert.ok(session?.includes('; Secure') && session.includes('; HttpOnly') && session.includes('; SameSite=Strict'),
  'HTTPS sessions should carry the Secure, HttpOnly, and SameSite flags')
const cookie = session.split(';')[0]

const agent = await request('/api/agents', { name: 'HTTPS ingress rehearsal' }, 201)
const base = '/api/agents/' + agent.id
const sockets = '/ws/agents/' + agent.id

function connect(path, headers, expected, input) {
  const url = new URL(sockets + path, origin)
  url.protocol = 'wss:'
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers, handshakeTimeout: 5000 })
    const timer = setTimeout(() => socket.terminate(), 10000)
    let output = ''
    socket.once('open', () => {
      if (input) socket.send(Buffer.from(input))
    })
    socket.on('message', frame => {
      output = (output + frame.toString()).slice(-5000)
      if (output.includes(expected)) {
        socket.close()
        resolve()
      }
    })
    socket.once('error', reject)
    socket.once('close', () => {
      clearTimeout(timer)
      reject(new Error('Connection closed before expected output on ' + path.split('?')[0]))
    })
  })
}

await request(base + '/computer', { action: 'start' })
try {
  await waitFor(async () => (await request(base + '/computer')).status === 'running', 'desktop behind HTTPS ingress')
  const headers = { origin, cookie }
  const banner = 'RFB 003.'
  await assert.rejects(connect('/watch', { origin }, banner), /403/)
  await assert.rejects(connect('/watch', { origin: 'https://foreign.invalid', cookie }, banner), /403/)
  await connect('/watch', headers, banner)
  const { key } = await request(base + '/takeover', {})
  try {
    const lease = '?lease=' + key
    await connect('/control' + lease, headers, banner)
    await connect('/terminal' + lease, headers, 'terminal-ok', "printf 'terminal-%s\\n' ok\r")
  } finally {
    await response(base + '/release', { key }, 204)
  }
  console.log('Verified HTTPS, desktop viewing and takeover, and terminal output through the deployment proxy')
} finally {
  await request(base + '/computer', { action: 'stop' })
}
