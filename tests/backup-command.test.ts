import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'

const id = '12345678-1234-1234-1234-123456789abc'
const home = 'openborg-home-' + id
const workspace = 'openborg-workspace-' + id

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'openborg-backup-command-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  // bash before 4.1, which macOS ships, does not stop at a failed [[ ]] under set -e, so each check exits itself.
  writeFileSync(join(directory, 'docker'), `#!/usr/bin/env bash
set -eu
case "$1 $2" in
  'create --name')
    [[ "$3" == 'openborg-maintenance-lock' ]] || exit 1
    mkdir "$TEST_DOCKER_DIR/maintenance"
    printf 'fixture-lock\\n'
    ;;
  'rm -v')
    [[ "$3" == '--' && "$4" == 'fixture-lock' ]] || exit 1
    rmdir "$TEST_DOCKER_DIR/maintenance"
    ;;
  'compose ps')
    printf 'db\\n'
    # A long listing makes grep -q exit before the writer finishes, which pipefail reports as a failed match.
    if [[ "$TEST_DOCKER_ERROR" == 'running' ]]; then printf 'api\\n'; for _ in $(seq 20000); do printf 'service-padding\\n'; done; fi
    ;;
  'compose images') printf 'pg-fixture\\n' ;;
  'compose create') [[ "$3" == 'agent-image' ]] ;;
  'inspect -f') printf 'openborg_shared\\n' ;;
  'ps --filter') [[ "$TEST_DOCKER_ERROR" != 'guests' ]] ;;
  'volume ls') [[ "$TEST_DOCKER_ERROR" != 'list' ]] ;;
  'volume inspect') test -e "$TEST_DOCKER_DIR/$3" ;;
  'volume create')
    [[ "$TEST_DOCKER_ERROR" != 'create' || "$3" != '${workspace}' ]] || exit 1
    if [[ "$TEST_DOCKER_ERROR" == 'block-create' && "$3" == '${home}' ]]; then
      touch "$TEST_DOCKER_DIR/restore-entered"
      until [[ -e "$TEST_DOCKER_DIR/continue" ]]; do sleep 0.02; done
    fi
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
  'run --rm')
    # What is in the shared folder, and what a restore extracts into it.
    if [[ "$*" == *'--entrypoint ls '*'src=openborg_shared,dst=/volume,readonly '* && "$TEST_DOCKER_ERROR" == 'shared-files' ]]; then printf 'prices.csv\\n'; fi
    if [[ "$*" == *'--entrypoint tar '*'src=openborg_shared,dst=/volume '*' -xzf '* ]]; then touch "$TEST_DOCKER_DIR/shared-restored"; fi
    cat >/dev/null
    ;;
  *) exit 99 ;;
esac
`, { mode: 0o700 })
  const snapshot = join(directory, 'snapshot')
  const args = (command: string) => ['bin/openborg', command, snapshot]
  const env = (error = '') => ({
    ...process.env, PATH: directory + ':' + (process.env.PATH ?? '/usr/bin:/bin'),
    TEST_DOCKER_DIR: directory, TEST_DOCKER_ERROR: error,
  })
  function run(command: string, error = '') {
    return spawnSync('bash', args(command), { env: env(error), encoding: 'utf8' })
  }
  return { directory, snapshot, run, args, env }
}

function makeSnapshot(snapshot: string, ...more: string[]) {
  mkdirSync(snapshot)
  const files = ['database.dump', home + '.tar.gz', workspace + '.tar.gz', ...more]
  const manifest = files.map(file => {
    writeFileSync(join(snapshot, file), file)
    return createHash('sha256').update(file).digest('hex') + '  ' + file
  })
  writeFileSync(join(snapshot, 'SHA256SUMS'), manifest.join('\n') + '\n')
}

test('backup fails if Docker cannot confirm agent state or enumerate volumes', t => {
  const { snapshot, run } = fixture(t)
  for (const error of ['list', 'guests']) {
    const result = run('backup', error)
    assert.equal(result.status, 1, result.stdout)
    assert.equal(existsSync(snapshot), false)
  }
})

test('backup refuses to run while application services are running, however long the service list', t => {
  const { snapshot, run } = fixture(t)
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = run('backup', 'running')
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /Stop api, dispatcher, and runtime/)
    assert.equal(existsSync(snapshot), false)
  }
})

test('backup adds the shared folder to the snapshot and its checksums', t => {
  const { snapshot, run } = fixture(t)
  const result = run('backup')
  assert.equal(result.status, 0, result.stderr)
  const listed = readFileSync(join(snapshot, 'SHA256SUMS'), 'utf8').trim().split('\n').map(line => line.split(/\s+/)[1])
  assert.deepEqual(listed, ['database.dump', 'shared-folder.tar.gz'])
  assert.ok(existsSync(join(snapshot, 'shared-folder.tar.gz')))
})

test('restore puts the shared folder back only where it replaces nothing', t => {
  const { directory, snapshot, run } = fixture(t)
  makeSnapshot(snapshot, 'shared-folder.tar.gz')
  const refused = run('restore', 'shared-files')
  assert.equal(refused.status, 1, refused.stdout)
  assert.match(refused.stderr, /The shared folder already has files/)
  // It refuses before it creates a volume or writes a file.
  assert.equal(existsSync(join(directory, home)), false)
  assert.equal(existsSync(join(directory, 'shared-restored')), false)
  const restored = run('restore')
  assert.equal(restored.status, 0, restored.stderr)
  assert.ok(existsSync(join(directory, home)))
  assert.ok(existsSync(join(directory, 'shared-restored')))
})

test('a snapshot from before the shared folder restores without touching it, and names it only once', t => {
  const { directory, snapshot, run } = fixture(t)
  makeSnapshot(snapshot)
  const older = run('restore', 'shared-files')
  assert.equal(older.status, 0, older.stderr)
  assert.equal(existsSync(join(directory, 'shared-restored')), false)
  const twice = fixture(t)
  makeSnapshot(twice.snapshot, 'shared-folder.tar.gz', 'shared-folder.tar.gz')
  const result = twice.run('restore')
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, /Invalid backup filename/)
})

test('restore rolls back earlier volumes when a later volume fails to create', t => {
  const { directory, snapshot, run } = fixture(t)
  makeSnapshot(snapshot)
  const failure = run('restore', 'create')
  assert.equal(failure.status, 1, failure.stdout)
  assert.equal(existsSync(join(directory, home)), false)
  const retry = run('restore')
  assert.equal(retry.status, 0, retry.stderr)
  assert.ok(existsSync(join(directory, home)))
  assert.ok(existsSync(join(directory, workspace)))
})

test('only one maintenance operation can run while a restore creates volumes', { timeout: 12000 }, async t => {
  const { directory, snapshot, run, args, env } = fixture(t)
  makeSnapshot(snapshot)
  const first = spawn('bash', args('restore'), { env: env('block-create'), stdio: 'ignore' })
  const finished = new Promise<number | null>((resolve, reject) => {
    first.once('exit', resolve)
    first.once('error', reject)
  })
  try {
    const marker = join(directory, 'restore-entered')
    const deadline = Date.now() + 5000
    while (!existsSync(marker) && Date.now() < deadline) await sleep(20)
    assert.ok(existsSync(marker), 'The first restore reached volume creation')
    const second = run('restore')
    assert.equal(second.status, 1, second.stdout)
    assert.match(second.stderr, /maintenance lock/)
    assert.equal(existsSync(join(directory, home)), false)
  } finally {
    writeFileSync(join(directory, 'continue'), '')
    assert.equal(await finished, 0)
  }
  assert.ok(existsSync(join(directory, home)))
  assert.ok(existsSync(join(directory, workspace)))
  assert.equal(existsSync(join(directory, 'maintenance')), false)
})
