import assert from 'node:assert/strict'
import { test } from 'node:test'
import { providerOutputFilter } from '../apps/control/provider-output.ts'

test('provider output does not publish a credential across any split point', () => {
  const key = 'provider-fixture-key'
  const text = 'Before ' + key + ' after ' + key + '.'
  for (let split = 0; split <= text.length; split++) {
    const filter = providerOutputFilter(key)
    const first = filter.write(text.slice(0, split))
    assert.ok(!first.includes(key))
    assert.equal(first + filter.write(text.slice(split)) + filter.finish(), 'Before [redacted] after [redacted].')
  }
})

test('overlapping matches cannot leak through the next streaming boundary', () => {
  const filter = providerOutputFilter('aba')
  assert.equal(filter.write('ababa'), '[redacted]b')
  assert.equal(filter.write('ba'), '[redacted]')
  assert.equal(filter.finish(), '')
})

test('the replacement cannot recreate a configured key when it joins adjacent output', () => {
  const key = 'redacted'
  const filter = providerOutputFilter(key)
  const text = 'reredacteddacted'
  assert.ok(!filter.redact(text).includes(key))
  const streamed = filter.write(text.slice(0, 6)) + filter.write(text.slice(6)) + filter.finish()
  assert.ok(!streamed.includes(key))
})

test('the provider output filter releases normal text and retains possible credential prefixes', () => {
  const filter = providerOutputFilter('fixture-secret')
  assert.equal(filter.write('Plain text. '), 'Plain text. ')
  assert.equal(filter.write('A fixt'), 'A ')
  assert.equal(filter.write('ure result'), 'fixture result')
  assert.equal(filter.write(' and a fixture'), ' and a ')
  assert.equal(filter.finish(), 'fixture')
  assert.equal(filter.redact('Echo fixture-secret'), 'Echo [redacted]')
  assert.equal(providerOutputFilter().write('Unchanged'), 'Unchanged')
})
