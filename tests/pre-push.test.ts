import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const hook = '.githooks/pre-push'
const gitDir = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).stdout.trim()

// Runs the hook with a stand-in npm that records its arguments and exits with the given status.
function push(refs: string, npmStatus = 0) {
  const bin = mkdtempSync(join(tmpdir(), 'openborg-pre-push-'))
  const calls = join(bin, 'calls')
  const inherited = join(bin, 'inherited')
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho "$*" >> "' + calls + '"\nenv | grep -E "^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR|OBJECT_DIRECTORY)=" >> "' + inherited + '"\nexit ' + npmStatus + '\n')
  chmodSync(join(bin, 'npm'), 0o755)
  // git sets these for a hook. The hook must not pass them on.
  const env = { ...process.env, PATH: bin + ':' + process.env.PATH, GIT_DIR: gitDir, GIT_INDEX_FILE: join(bin, 'index'), GIT_PREFIX: '' }
  const result = spawnSync('bash', [hook], { input: refs, env })
  return {
    status: result.status, npm: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [],
    inherited: existsSync(inherited) ? readFileSync(inherited, 'utf8').trim() : '',
  }
}

test('the pre-push hook runs lint, type checks, and unit tests, and stops a failing push', () => {
  const none = '0'.repeat(40)
  const commit = 'a'.repeat(40)
  assert.deepEqual(push(`refs/heads/work ${commit} refs/heads/work ${none}\n`), { status: 0, npm: ['run lint', 'run check', 'test'], inherited: '' })
  assert.deepEqual(push(`refs/heads/work ${commit} refs/heads/work ${none}\n`, 1), { status: 1, npm: ['run lint'], inherited: '' })
  assert.deepEqual(push(`(delete) ${none} refs/heads/work ${commit}\n`), { status: 0, npm: [], inherited: '' })
  assert.deepEqual(push(''), { status: 0, npm: [], inherited: '' })
  assert.ok(statSync(hook).mode & 0o111, 'the hook must stay executable')
  assert.match(JSON.parse(readFileSync('package.json', 'utf8')).scripts.prepare, /core\.hooksPath \.githooks/)
})


test('tests that build scratch repositories leave the repository git points them at alone', () => {
  // A hook, `git bisect run`, and `git rebase --exec` all run commands with GIT_DIR set.
  const scratch = mkdtempSync(join(tmpdir(), 'openborg-scratch-'))
  const git = (...args: string[]) => spawnSync('git', args, { cwd: scratch, encoding: 'utf8' }).stdout.trim()
  git('init', '-q')
  const config = readFileSync(join(scratch, '.git', 'config'), 'utf8')
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_DIR: join(scratch, '.git'), GIT_INDEX_FILE: join(scratch, '.git', 'index') }
  delete env.NODE_TEST_CONTEXT
  for (const file of ['tests/desktop-build-paths.test.ts', 'tests/private-sync.test.ts', 'tests/stable-release-gate.test.ts']) {
    const run = spawnSync(process.execPath, [file], { env, encoding: 'utf8' })
    assert.equal(run.status, 0, file + '\n' + run.stdout.slice(-2000) + run.stderr.slice(-2000))
  }
  assert.equal(git('for-each-ref'), '')
  assert.equal(readFileSync(join(scratch, '.git', 'config'), 'utf8'), config)
})
