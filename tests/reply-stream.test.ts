import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runOutputPayloads } from '../apps/control/run-output.ts'
import { mergeOutput, reconcileOutputs, type LiveOutput } from '../apps/web/live-output.ts'

const stream = (saved: string, ...pieces: [number, string][]) =>
  pieces.reduce<LiveOutput | undefined>((live, [at, text]) => mergeOutput(live, saved, { at, text }), undefined)

test('reply notifications fit the PostgreSQL payload limit and rejoin at their offsets', () => {
  // Control characters and split surrogate pairs take the most bytes once JSON escapes them.
  const text = '\u0001'.repeat(1501) + '😀'.repeat(900) + 'é"\n'.repeat(700)
  const payloads = runOutputPayloads('agent', 'run', 7, text)
  assert.ok(payloads.length > 1)
  let rebuilt = ''
  for (const payload of payloads) {
    assert.ok(Buffer.byteLength(payload) < 8000)
    const event = JSON.parse(payload)
    assert.deepEqual([event.agent, event.run, event.at], ['agent', 'run', 7 + rebuilt.length])
    rebuilt += event.text
  }
  assert.equal(rebuilt, text)
  assert.deepEqual(runOutputPayloads('agent', 'run', 0, ''), [])
})

test('streamed reply text appends in order and skips repeated or overlapping pieces', () => {
  assert.equal(stream('', [0, 'Hello'], [5, ', wor'], [10, 'ld'])?.text, 'Hello, world')
  assert.equal(stream('', [0, 'Hello'], [0, 'Hello'], [3, 'lo, world'])?.text, 'Hello, world')
  assert.deepEqual(stream('', [0, 'Hello'], [5, '!'])?.pending, [])
})

test('text past a gap waits until the saved reply or an earlier piece reaches it', () => {
  const waiting = stream('Hel', [5, ', world'])
  assert.deepEqual([waiting?.text, waiting?.pending.length], ['Hel', 1])
  assert.equal(mergeOutput(waiting, 'Hello').text, 'Hello, world')
  assert.equal(stream('', [5, ', world'], [0, 'Hello'])?.text, 'Hello, world')
  // A saved reply that has passed the waiting piece wins, and the piece is dropped.
  assert.deepEqual(mergeOutput(waiting, 'Hello, world. Done.'), { text: 'Hello, world. Done.', pending: [] })
})

test('streamed text stays ahead of an older saved reply and never moves backwards', () => {
  const ahead = stream('', [0, 'Hello, world'])
  assert.equal(mergeOutput(ahead, 'Hello').text, 'Hello, world')
  assert.equal(mergeOutput(ahead, 'Hello, world').text, 'Hello, world')
})

test('a retried run or a disagreeing saved reply replaces the streamed text', () => {
  const first = stream('', [0, 'First attempt'])
  assert.equal(mergeOutput(first, '', { at: 0, text: 'Second' }).text, 'Second')
  assert.deepEqual(mergeOutput(first, 'Other'), { text: 'Other', pending: [] })
  // A piece that contradicts the text before it is dropped. The saved reply fills in later.
  assert.equal(mergeOutput(first, 'First attempt', { at: 6, text: 'ATTEMPT again' }).text, 'First attempt')
})

test('pieces that never connect are bounded', () => {
  let live: LiveOutput | undefined
  for (let piece = 0; piece < 500; piece++) live = mergeOutput(live, '', { at: 10 + piece * 2, text: 'ab' })
  assert.deepEqual([live?.text, live?.pending.length], ['', 200])
})

test('text that arrives before its run is loaded survives an older saved conversation', () => {
  const early = { run: mergeOutput(undefined, '', { at: 0, text: 'First part. ' }) }
  // A request sent before the run existed can return after its first text.
  const afterStalePoll = reconcileOutputs(early, [{ id: 'older', output: 'Done.', active: false }])
  assert.equal(afterStalePoll.run.text, 'First part. ')
  const working = reconcileOutputs(afterStalePoll, [{ id: 'run', output: '', active: true }])
  assert.equal(working.run.text, 'First part. ')
  assert.equal(reconcileOutputs(working, [{ id: 'run', output: 'First part. Second part.', active: true }]).run.text, 'First part. Second part.')
  assert.deepEqual(reconcileOutputs(working, [{ id: 'run', output: 'First part. Second part.', active: false }]), {})
})

test('saved conversations start tracking working runs and keep little for unknown ones', () => {
  const idle = {}
  assert.equal(reconcileOutputs(idle, [{ id: 'older', output: 'Done.', active: false }]), idle)
  assert.deepEqual(reconcileOutputs(idle, [{ id: 'run', output: 'Saved', active: true }]), { run: { text: 'Saved', pending: [] } })
  const unknown = Object.fromEntries(Array.from({ length: 9 }, (_, index) => ['run' + index, { text: 'x', pending: [] }]))
  assert.deepEqual(Object.keys(reconcileOutputs(unknown, [])), ['run5', 'run6', 'run7', 'run8'])
})
