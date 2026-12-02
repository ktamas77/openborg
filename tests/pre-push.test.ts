import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const hook = '.githooks/pre-push'

// Runs the hook with a stand-in npm that records its arguments and exits with the given status.
function push(refs: string, npmStatus = 0) {
  const bin = mkdtempSync(join(tmpdir(), 'openborg-pre-push-'))
  const calls = join(bin, 'calls')
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho "$*" >> "' + calls + '"\nexit ' + npmStatus + '\n')
  chmodSync(join(bin, 'npm'), 0o755)
  const result = spawnSync('bash', [hook], { input: refs, env: { ...process.env, PATH: bin + ':' + process.env.PATH } })
  return { status: result.status, npm: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] }
}

test('the pre-push hook runs lint, type checks, and unit tests, and stops a failing push', () => {
  const none = '0'.repeat(40)
  const commit = 'a'.repeat(40)
  assert.deepEqual(push(`refs/heads/work ${commit} refs/heads/work ${none}\n`), { status: 0, npm: ['run lint', 'run check', 'test'] })
  assert.deepEqual(push(`refs/heads/work ${commit} refs/heads/work ${none}\n`, 1), { status: 1, npm: ['run lint'] })
  assert.deepEqual(push(`(delete) ${none} refs/heads/work ${commit}\n`), { status: 0, npm: [] })
  assert.deepEqual(push(''), { status: 0, npm: [] })
  assert.ok(statSync(hook).mode & 0o111, 'the hook must stay executable')
  assert.match(JSON.parse(readFileSync('package.json', 'utf8')).scripts.prepare, /core\.hooksPath \.githooks/)
})
