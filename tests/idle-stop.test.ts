import assert from 'node:assert/strict'
import { test } from 'node:test'
import { idleChoices, idleChoiceText, idleLongEnough, idleMinutesSql, idleRange, standardIdleMinutes } from '../apps/control/idle-stop.ts'

process.env.RUNTIME_TOKEN ??= 'idle-stop-test-runtime-token-0123456789abcdef'
const { idleMinutes, idleStopSetting, stopIdleComputers } = await import('../apps/control/computer.ts')

test('computers stop after 30 minutes without use until the owner chooses another time or turns it off', () => {
  assert.equal(standardIdleMinutes, 30)
  assert.equal(idleMinutesSql, 'COALESCE((SELECT minutes FROM computer_idle_stop), 30)')
  assert.deepEqual(idleRange, { least: 5, most: 1440 })
  for (const minutes of [0, 5, 30, 1440]) assert.equal(idleMinutes.parse(minutes), minutes)
  for (const minutes of [-1, 1, 4, 1441, 2.5, '30', null]) assert.equal(idleMinutes.safeParse(minutes).success, false, String(minutes))
})

test('the workspace offers the usual times and keeps one that was set through the API', () => {
  assert.deepEqual(idleChoices(30), [0, 15, 30, 60, 120, 240])
  assert.deepEqual(idleChoices(45), [0, 15, 30, 45, 60, 120, 240])
  assert.deepEqual([0, 15, 45, 60, 120, 1440].map(idleChoiceText),
    ['Never', 'After 15 minutes', 'After 45 minutes', 'After 1 hour', 'After 2 hours', 'After 24 hours'])
})

test('a computer is idle long enough once the whole time has passed since it was last used', () => {
  assert.equal(idleLongEnough(0, 1_799_999, 1800), false)
  assert.equal(idleLongEnough(0, 1_800_000, 1800), true)
  assert.equal(idleLongEnough(0, 10_000_000, 0), false, 'no time means computers stay on')
})

// A database that answers the setting and the agents without a task, and records what it was asked.
function database(minutes: number, agents: string[]) {
  const asked: { text: string; values?: unknown[] }[] = []
  const query = async (text: string, values?: unknown[]) => {
    asked.push({ text, values })
    if (text.includes('AS minutes')) return { rows: [{ minutes }], rowCount: 1 }
    if (text.includes('FROM agents a')) return { rows: agents.map(id => ({ id })), rowCount: agents.length }
    return { rows: [], rowCount: 0 }
  }
  return { asked, query } as unknown as { asked: typeof asked } & NonNullable<Parameters<typeof stopIdleComputers>[1]>
}
function runtimeAnswers(stopped: string[]) {
  const calls: { url: string; body: unknown }[] = []
  const fetch = globalThis.fetch
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) })
    return new Response(JSON.stringify({ stopped }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof globalThis.fetch
  return { calls, restore: () => { globalThis.fetch = fetch } }
}

test('the owner’s time is asked of the runtime manager for the agents without a task, and a stopped computer stays off', async () => {
  const [idle, watched] = ['8d2f1c5e-0000-4000-8000-000000000002', '8d2f1c5e-0000-4000-8000-000000000003']
  const client = database(30, [idle, watched])
  const runtime = runtimeAnswers([idle])
  try {
    assert.deepEqual(await stopIdleComputers(undefined, client), [idle])
  } finally {
    runtime.restore()
  }
  // Agents whose task runs, or waits to run on an agent that works, are left out by the query.
  const agents = client.asked.find(({ text }) => text.includes('FROM agents a'))!.text
  assert.match(agents, /a\.halt_state = 'enabled'/)
  assert.match(agents, /r\.status = 'running' OR \(r\.status = 'queued' AND r\.available_at <= now\(\) AND NOT a\.work_paused\)/)
  assert.equal(runtime.calls.length, 1)
  assert.match(runtime.calls[0].url, /\/idle$/)
  assert.deepEqual(runtime.calls[0].body, { agents: [idle, watched], seconds: 1800 })
  const off = client.asked.find(({ text }) => text.startsWith('UPDATE agents SET computer_on = false'))
  assert.deepEqual(off?.values, [[idle]])
})

test('with the setting off, or no agent without a task, nothing is asked', async () => {
  const runtime = runtimeAnswers([])
  try {
    const off = database(0, ['8d2f1c5e-0000-4000-8000-000000000004'])
    assert.deepEqual(await stopIdleComputers(undefined, off), [])
    assert.ok(!off.asked.some(({ text }) => text.includes('FROM agents a')))
    assert.deepEqual(await stopIdleComputers(undefined, database(30, [])), [])
    assert.equal(runtime.calls.length, 0)
  } finally {
    runtime.restore()
  }
})

test('the setting is saved only when it changes', async () => {
  const same = database(30, [])
  assert.deepEqual(await idleStopSetting(30, same), { minutes: 30 })
  assert.ok(!same.asked.some(({ text }) => text.startsWith('INSERT')))
  const changed = database(30, [])
  assert.deepEqual(await idleStopSetting(0, changed), { minutes: 0 })
  const saved = changed.asked.find(({ text }) => text.startsWith('INSERT INTO computer_idle_stop'))
  assert.deepEqual(saved?.values, [0])
})
