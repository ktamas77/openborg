import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { openborgVersion } from '../apps/control/version.ts'

test('the API reports the packaged release version', () => {
  const packaged = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
  assert.match(openborgVersion, /^\d+\.\d+\.\d+$/)
  assert.equal(openborgVersion, packaged)
})
