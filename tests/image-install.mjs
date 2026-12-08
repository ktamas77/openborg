// Checks an installation started from the published images: sign-in, an agent, and its Linux desktop.
import assert from 'node:assert/strict'
import { ownerClient, waitFor } from './owner-client.mjs'

const origin = 'http://localhost:4080'
const health = await fetch(origin + '/health')
assert.equal(health.status, 200)
assert.match((await health.json()).version, /^\d+\.\d+\.\d+$/)
const { login, request } = ownerClient(origin)
await login()
const agent = await request('/api/agents', { name: 'Image install check' }, 201)
const base = '/api/agents/' + agent.id
await request(base + '/computer', { action: 'start' })
await waitFor(async () => (await request(base + '/computer')).status === 'running', 'agent desktop', 180000)
assert.ok(Array.isArray((await request(base + '/files')).files))
await request(base + '/computer', { action: 'stop' })
await waitFor(async () => (await request(base + '/computer')).status === 'stopped', 'agent desktop to stop')
console.log('Installed from the published images: signed in, created an agent, and started and stopped its Linux desktop')
