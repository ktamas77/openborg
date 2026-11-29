import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

const id = '12345678-1234-1234-1234-123456789abc'
const home = 'openborg-home-' + id
const workspace = 'openborg-workspace-' + id

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'openborg-backup-command-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, 'docker'), `#!/usr/bin/env bash
set -eu
case "$1 $2" in
  'compose ps') printf 'db\\n' ;;
  'compose images') printf 'pg-fixture\\n' ;;
  'ps --filter') [[ "$TEST_DOCKER_ERROR" != 'guests' ]] ;;
  'volume ls') [[ "$TEST_DOCKER_ERROR" != 'list' ]] ;;
  'volume inspect') test -e "$TEST_DOCKER_DIR/$3" ;;
  'volume create')
    [[ "$TEST_DOCKER_ERROR" != 'create' || "$3" != '${workspace}' ]]
    touch "$TEST_DOCKER_DIR/$3"
    ;;
  'volume rm')
    shift 2
    for volume in "$@"; do rm "$TEST_DOCKER_DIR/$volume"; done
    ;;
  'compose exec')
    case "$5" in
      psql) printf '0\\n' ;;
      pg_dump) printf 'database\\n' ;;
      pg_restore) cat >/dev/null ;;
      *) exit 99 ;;
    esac
    ;;
  'run --rm') cat >/dev/null ;;
  *) exit 99 ;;
esac
`, { mode: 0o700 })
  const snapshot = join(directory, 'snapshot')
  function run(command: string, error = '') {
    return spawnSync('bash', ['bin/openborg', command, snapshot], {
      env: { ...process.env, PATH: directory + ':' + (process.env.PATH ?? '/usr/bin:/bin'),
        TEST_DOCKER_DIR: directory, TEST_DOCKER_ERROR: error }, encoding: 'utf8',
    })
  }
  return { directory, snapshot, run }
}

test('backup fails if Docker cannot confirm agent state or enumerate volumes', t => {
  const { snapshot, run } = fixture(t)
  for (const error of ['list', 'guests']) {
    const result = run('backup', error)
    assert.equal(result.status, 1, result.stdout)
    assert.equal(existsSync(snapshot), false)
  }
})

test('restore rolls back earlier volumes when a later volume fails to create', t => {
  const { directory, snapshot, run } = fixture(t)
  mkdirSync(snapshot)
  const files = ['database.dump', home + '.tar.gz', workspace + '.tar.gz']
  const manifest = files.map(file => {
    writeFileSync(join(snapshot, file), file)
    return createHash('sha256').update(file).digest('hex') + '  ' + file
  })
  writeFileSync(join(snapshot, 'SHA256SUMS'), manifest.join('\n') + '\n')
  const failure = run('restore', 'create')
  assert.equal(failure.status, 1, failure.stdout)
  assert.equal(existsSync(join(directory, home)), false)
  const retry = run('restore')
  assert.equal(retry.status, 0, retry.stderr)
  assert.ok(existsSync(join(directory, home)))
  assert.ok(existsSync(join(directory, workspace)))
})
