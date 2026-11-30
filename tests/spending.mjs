import assert from 'node:assert/strict'
import { ownerClient, waitFor } from './owner-client.mjs'

const origin = process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080'
const owner = ownerClient(origin)
await owner.login()
const route = '/api/billing/limits'
const unrestricted = { agent: null, day: null, week: null, month: null }
const save = fields => owner.request(route, { ...unrestricted, ...fields })
const read = async agent => (await owner.request(route + (agent ? '?agent=' + agent : ''))).limits
const computer = agent => '/api/agents/' + agent.id + '/computer'
const runs = agent => '/api/agents/' + agent.id + '/runs'
const submit = (agent, prompt) => owner.request(runs(agent), { prompt }, 201)
const finish = (agent, id) => waitFor(async () => {
  const match = (await owner.request(runs(agent))).find(run => run.id === id)
  return match && !['queued','running'].includes(match.status) && match
}, 'budget fixture run')

const [left, right, unknown] = await Promise.all(['Reserve left', 'Reserve right', 'Unknown budget'].map((name, index) =>
  owner.request('/api/agents', { name, ...(index === 2 ? { model: 'unpriced-test-model' } : {}) }, 201)))
try {
  for (const agent of [left, right, unknown]) await owner.request(computer(agent), { action: 'start' })
  for (const agent of [left, right, unknown]) {
    await waitFor(async () => (await owner.request(computer(agent))).status === 'running', 'budget fixture computer')
  }
  assert.ok((await read()).every(window => window.cap === null))
  await save({ day: 10000, week: 20000, month: 30000 })
  assert.deepEqual((await read()).map(window => window.cap), [100_000_000, 200_000_000, 300_000_000])
  const first = await submit(left, 'Budget reservation fixture')
  const reservation = await waitFor(async () => (await read())[0].reserved, 'in-flight reservation')
  await save({ day: Math.ceil(reservation / 10000) + 1 })
  const second = await submit(right, 'Budget quick fixture')
  const blocked = await finish(right, second.id)
  assert.equal(blocked.status, 'failed')
  assert.match(blocked.error, /Installation daily budget cannot cover this call/)
  assert.equal((await finish(left, first.id)).status, 'completed')
  const [day, week, month] = await read()
  assert.equal(day.reserved, 0)
  assert.equal(day.recorded, 18)
  assert.equal(day.remaining, day.cap - day.recorded)
  for (const window of [day, week, month]) assert.match(window.reset, /T00:00:00\.000Z$/)
  assert.equal(new Date(week.reset).getUTCDay(), 1)
  assert.equal(new Date(month.reset).getUTCDate(), 1)

  const unpriced = await submit(unknown, 'Budget quick fixture')
  assert.match((await finish(unknown, unpriced.id)).error, /budget needs a model with a known estimate/)
  await save({})
  await save({ agent: left.id, week: 0 })
  const refused = await submit(left, 'Budget quick fixture')
  assert.match((await finish(left, refused.id)).error, /Agent weekly budget cannot cover this call/)
  const allowed = await submit(right, 'Budget quick fixture')
  assert.equal((await finish(right, allowed.id)).status, 'completed')
  await save({ agent: left.id })
  const resumed = await submit(left, 'Budget quick fixture')
  assert.equal((await finish(left, resumed.id)).status, 'completed')
  console.log('Verified concurrent reservations, recorded costs, UTC resets, separate agent caps, unknown price refusal, and disabling limits')
} finally {
  await save({})
  await save({ agent: left.id })
  await Promise.all([left, right, unknown].map(agent => owner.request(computer(agent), { action: 'stop' })))
}
