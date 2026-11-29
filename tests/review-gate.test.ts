import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('the merge command requires a current CodeMouse approval and successful GitHub gates', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'openborg-review-gate-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const head = 'a'.repeat(40)
  await writeFile(join(directory, 'gh'), `#!/usr/bin/env bash
set -euo pipefail
case "$1 ${'$'}{2:-}" in
  'repo view') printf 'ktamas77/openborg\\n' ;;
  'pr view')
    if [[ "$*" == *mergeStateStatus* ]]; then
      printf '%s\\n' "$OPENBORG_TEST_MERGE_STATE"
    else
      printf '%s\\tmain\\tOPEN\\tfalse\\n' "$OPENBORG_TEST_HEAD"
    fi ;;
  'api --paginate') printf '[[{"user":{"login":"%s","type":"%s"},"state":"%s","commit_id":"%s","html_url":"https://github.com/ktamas77/openborg/pull/12#pullrequestreview-1","submitted_at":"2026-01-01T00:00:00Z","id":1}]]\\n' "$OPENBORG_TEST_LOGIN" "$OPENBORG_TEST_REVIEWER_TYPE" "$OPENBORG_TEST_REVIEW" "$OPENBORG_TEST_REVIEW_SHA" ;;
  'api repos/ktamas77/openborg/branches/main/protection') printf '{"required_conversation_resolution":{"enabled":true},"required_status_checks":{"strict":true,"contexts":["slice","CodeMouse approval"]}}\\n' ;;
  'pr checks') printf '%s\\n' "$OPENBORG_TEST_CHECKS"; exit "$OPENBORG_TEST_CHECK_EXIT" ;;
  'api --method') printf 'publish %s\\n' "$*" ;;
  'pr merge') printf 'merge %s\\n' "$*" ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 })
  const run = (settings: NodeJS.ProcessEnv = {}) => spawnSync(
    fileURLToPath(new URL('../bin/merge-reviewed-pr', import.meta.url)),
    ['12'], { encoding: 'utf8', env: {
      ...process.env, PATH: directory + delimiter + process.env.PATH,
      OPENBORG_TEST_HEAD: head, OPENBORG_TEST_LOGIN: 'codemouseai[bot]', OPENBORG_TEST_REVIEWER_TYPE: 'Bot', OPENBORG_TEST_REVIEW: 'APPROVED', OPENBORG_TEST_REVIEW_SHA: head,
      OPENBORG_TEST_MERGE_STATE: 'CLEAN', OPENBORG_TEST_CHECK_EXIT: '0',
      OPENBORG_TEST_CHECKS: '[{"name":"slice","bucket":"pass"}]', ...settings,
    } },
  )
  const allowed = run()
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.match(allowed.stdout, new RegExp('statuses/' + head + '.*state=success'))
  assert.match(allowed.stdout, new RegExp('--match-head-commit ' + head))
  for (const settings of [
    { OPENBORG_TEST_REVIEW: 'COMMENTED' },
    { OPENBORG_TEST_LOGIN: 'other-reviewer', OPENBORG_TEST_REVIEWER_TYPE: 'User' },
    { OPENBORG_TEST_REVIEW_SHA: 'b'.repeat(40) },
    { OPENBORG_TEST_MERGE_STATE: 'BLOCKED' },
    { OPENBORG_TEST_CHECK_EXIT: '8' },
    { OPENBORG_TEST_CHECKS: '[]' },
  ]) {
    const blocked = run(settings)
    assert.notEqual(blocked.status, 0)
    assert.doesNotMatch(blocked.stdout, /pr merge/)
    if (!settings.OPENBORG_TEST_MERGE_STATE) assert.doesNotMatch(blocked.stdout, /publish/)
  }
})
