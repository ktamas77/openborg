import './scratch-git-env.ts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('stable desktop signing requires a matching tag on main and successful checks on that commit', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'openborg-stable-release-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: directory, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const tag = 'v1.0.0'
  const manifest = JSON.stringify({ version: '1.0.0' })
  const desktop = join(directory, 'apps', 'desktop')
  await mkdir(desktop, { recursive: true })
  await writeFile(join(directory, 'package.json'), manifest)
  await writeFile(join(desktop, 'package.json'), manifest)
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Release candidate')
  const head = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/main', head)
  git('tag', tag)
  await writeFile(join(directory, 'gh'), `#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == api && "$2" == *"branch=main&head_sha=$OPENBORG_TEST_HEAD" ]]
case "$2" in
  */ci.yml/*) printf '%s\\n' "$OPENBORG_TEST_CI_RUNS" ;;
  */release-rehearsal.yml/*) printf '%s\\n' "$OPENBORG_TEST_REHEARSAL_RUNS" ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 })

  const success = { head_sha: head, head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success',
    created_at: '2026-01-01T10:00:00Z', id: 1 }
  const rehearsal = { ...success, event: 'workflow_dispatch' }
  const run = (ci = [success], rehearsalRuns = [rehearsal]) => spawnSync('bash', [
    fileURLToPath(new URL('../bin/verify-desktop-release', import.meta.url)), tag,
  ], { cwd: directory, encoding: 'utf8', env: {
    ...process.env, GITHUB_REPOSITORY: 'fixture/openborg', PATH: directory + delimiter + process.env.PATH,
    OPENBORG_TEST_HEAD: head, OPENBORG_TEST_CI_RUNS: JSON.stringify({ workflow_runs: ci }),
    OPENBORG_TEST_REHEARSAL_RUNS: JSON.stringify({ workflow_runs: rehearsalRuns }),
  } })
  const allow = run()
  assert.equal(allow.status, 0, allow.stderr)
  for (const ci of [
    [{ ...success, event: 'pull_request' }],
    [{ ...success, head_branch: 'feature' }],
    [{ ...success, head_sha: 'a'.repeat(40) }],
    [success, { ...success, conclusion: 'failure', created_at: '2026-01-01T11:00:00Z', id: 2 }],
  ]) {
    assert.match(run(ci).stderr, /Wait for ci\.yml/)
  }
  assert.match(run([success], []).stderr, /Wait for release-rehearsal\.yml/)

  await writeFile(join(desktop, 'package.json'), JSON.stringify({ version: '1.0.1' }))
  assert.match(run().stderr, /Update the version in apps\/desktop\/package\.json/)
  await writeFile(join(desktop, 'package.json'), manifest)
  git('switch', '-qc', 'unmerged')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-qm', 'Unmerged change')
  assert.match(run().stderr, /tag must point to the checked-out commit/)
  git('tag', '-f', tag)
  assert.match(run().stderr, /tag must point to a commit on main/)
})
