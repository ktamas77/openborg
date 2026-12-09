import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const head = 'a'.repeat(40)
const earlier = 'b'.repeat(40)
const review = (login: string, state: string, commit = head, type = login.endsWith('[bot]') ? 'Bot' : 'User') =>
  ({ user: { login, type }, state, commit_id: commit })
const codeMouse = review('codemouseai[bot]', 'APPROVED')
type Settings = { author?: string, reviews?: ReturnType<typeof review>[], mergeState?: string, checks?: string, checkExit?: string }

// Runs bin/merge-reviewed-pr against a stand-in gh. The reviews are given in the order they were submitted.
async function gate(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'openborg-review-gate-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'gh'), `#!/usr/bin/env bash
set -euo pipefail
case "$1 ${'$'}{2:-}" in
  'repo view') printf 'ktamas77/openborg\\n' ;;
  'pr view')
    if [[ "$*" == *mergeStateStatus* ]]; then
      printf '%s\\n' "$OPENBORG_TEST_MERGE_STATE"
    else
      printf '%s\\tmain\\tOPEN\\tfalse\\t%s\\n' "$OPENBORG_TEST_HEAD" "$OPENBORG_TEST_AUTHOR"
    fi ;;
  'api --paginate') printf '%s\\n' "$OPENBORG_TEST_REVIEWS" ;;
  'api repos/ktamas77/openborg/branches/main/protection') printf '{"required_conversation_resolution":{"enabled":true},"required_status_checks":{"strict":true,"contexts":["slice","CodeMouse approval"]}}\\n' ;;
  'pr checks') printf '%s\\n' "$OPENBORG_TEST_CHECKS"; exit "$OPENBORG_TEST_CHECK_EXIT" ;;
  'api --method') printf 'publish %s\\n' "$*" ;;
  'pr merge') printf 'merge %s\\n' "$*" ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 })
  return ({ author = 'ktamas77', reviews = [codeMouse], mergeState = 'CLEAN', checks = '[{"name":"slice","bucket":"pass"}]', checkExit = '0' }: Settings = {}) => spawnSync(
    fileURLToPath(new URL('../bin/merge-reviewed-pr', import.meta.url)),
    ['12'], { encoding: 'utf8', env: {
      ...process.env, PATH: directory + delimiter + process.env.PATH,
      OPENBORG_TEST_HEAD: head, OPENBORG_TEST_AUTHOR: author, OPENBORG_TEST_MERGE_STATE: mergeState, OPENBORG_TEST_CHECK_EXIT: checkExit, OPENBORG_TEST_CHECKS: checks,
      // gh returns one array for each page it fetched.
      OPENBORG_TEST_REVIEWS: JSON.stringify([reviews.map((entry, index) => ({
        ...entry, id: index + 1, submitted_at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
        html_url: 'https://github.com/ktamas77/openborg/pull/12#pullrequestreview-' + (index + 1),
      }))]),
    } },
  )
}
const merges = (result: ReturnType<typeof spawnSync>) => {
  assert.equal(result.status, 0, String(result.stderr))
  assert.match(String(result.stdout), new RegExp('statuses/' + head + '.*state=success'))
  assert.match(String(result.stdout), new RegExp('--match-head-commit ' + head))
}

test('the merge command requires a current CodeMouse approval and successful GitHub gates', async t => {
  const run = await gate(t)
  merges(run())
  for (const settings of [
    { reviews: [review('codemouseai[bot]', 'COMMENTED')] },
    { reviews: [review('other-reviewer', 'APPROVED')] },
    { reviews: [review('codemouseai[bot]', 'APPROVED', earlier)] },
    { mergeState: 'BLOCKED' },
    { checkExit: '8' },
    { checks: '[]' },
  ]) {
    const blocked = run(settings)
    assert.notEqual(blocked.status, 0)
    assert.doesNotMatch(blocked.stdout, /pr merge/)
    if (!settings.mergeState) assert.doesNotMatch(blocked.stdout, /publish/)
  }
})

test('a pull request by anyone but the owner also waits for the owner’s approval of its current commit', async t => {
  const run = await gate(t)
  const waits = (author: string, reviews: Settings['reviews']) => {
    const blocked = run({ author, reviews })
    assert.equal(blocked.status, 1)
    assert.equal(blocked.stderr.trim(),
      `Waiting for ktamas77 to approve the current commit. A pull request by ${author} does not merge on CodeMouse's approval alone.`)
    // It stops before it publishes the approval status.
    assert.equal(blocked.stdout, '')
  }
  waits('visitor', [codeMouse])
  waits('dependabot[bot]', [codeMouse])
  // Another reviewer, the author, or an app that carries the owner’s name does not stand in for the owner.
  waits('visitor', [codeMouse, review('other-reviewer', 'APPROVED')])
  waits('visitor', [codeMouse, review('visitor', 'APPROVED')])
  waits('visitor', [codeMouse, review('ktamas77', 'APPROVED', head, 'Bot')])
  // A commit pushed after the approval has not been approved, and the owner can take an approval back.
  waits('visitor', [codeMouse, review('ktamas77', 'APPROVED', earlier)])
  waits('visitor', [codeMouse, review('ktamas77', 'APPROVED'), review('ktamas77', 'CHANGES_REQUESTED')])
  waits('visitor', [codeMouse, review('ktamas77', 'APPROVED'), review('ktamas77', 'DISMISSED')])

  merges(run({ author: 'visitor', reviews: [codeMouse, review('ktamas77', 'APPROVED')] }))
  merges(run({ author: 'visitor', reviews: [review('ktamas77', 'APPROVED'), codeMouse] }))
  merges(run({ author: 'visitor', reviews: [codeMouse, review('ktamas77', 'CHANGES_REQUESTED'), review('ktamas77', 'APPROVED')] }))
  // A comment after the approval leaves it standing, as it does on GitHub.
  merges(run({ author: 'visitor', reviews: [codeMouse, review('ktamas77', 'APPROVED'), review('ktamas77', 'COMMENTED')] }))
  // The owner’s own pull request needs no review by the owner, who could not give one.
  merges(run({ author: 'ktamas77' }))
})
