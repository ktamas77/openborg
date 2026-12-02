import './scratch-git-env.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

const id = '12345678-1234-1234-1234-123456789abc'

function fixture(t: TestContext, host: string) {
  const stage = mkdtempSync(join(tmpdir(), 'openborg-private-sync-'))
  t.after(() => rmSync(stage, { recursive: true, force: true }))
  const destination = join(stage, 'private.git')
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  execFileSync(git, ['init', '-q', '--bare', '--template=', destination])
  function script(name: string, source: string) {
    writeFileSync(join(stage, name), '#!/usr/bin/env bash\nset -euo pipefail\n' + source, { mode: 0o700 })
  }
  script('docker', `
[[ "$1 $2 $3 $4 $5 $6" == 'compose exec -T api node apps/control/export-agent-cli.ts' ]]
printf 'selected content for %s\\n' "$8"
`)
  script('git', `
args=()
for arg in "$@"; do
  if [[ "$arg" == "$SYNC_REMOTE.git" ]]; then arg=$SYNC_DEST; fi
  args+=("$arg")
done
exec "$SYNC_REAL_GIT" "\${args[@]}"
`)
  const privacy = `
count=$(cat "$SYNC_COUNT" 2>/dev/null || echo 0)
echo "$((count + 1))" > "$SYNC_COUNT"
if [[ "$SYNC_PRIVATE" == false || ( "$SYNC_PRIVATE" == expires && "$count" -ge 2 ) ]]; then
  printf '%s\\n' '{"private":false,"visibility":"public","full_name":"account/agent-files"}'
else
  printf '%s\\n' '{"private":true,"visibility":"private","full_name":"account/agent-files"}'
fi
`
  script('gh', `[[ "$*" == 'api --hostname github.com repos/account/agent-files' ]]\n` + privacy)
  script('curl', `[[ "$*" == *'/api/v1/repos/account/agent-files' ]]
IFS= read -r header
[[ "$header" == 'Authorization: token example-fixture-secret' && "$*" != *example-fixture-secret* ]]
` + privacy)
  const remote = host + '/account/agent-files'
  const tokenPath = join(stage, 'token')
  const countPath = join(stage, 'count')
  writeFileSync(tokenPath, 'example-fixture-secret\n', { mode: 0o600 })
  function sync(files: string[], privacyState = 'true', push = false) {
    writeFileSync(countPath, '0\n')
    return spawnSync('bash', ['bin/openborg', 'sync-files', ...(push ? ['--push'] : []), id, remote, ...files], {
      encoding: 'utf8',
      env: {
        ...process.env, PATH: stage + ':' + process.env.PATH,
        GITEA_USERNAME: 'example-user', GITEA_TOKEN_FILE: tokenPath, SYNC_COUNT: countPath, SYNC_PRIVATE: privacyState,
        SYNC_REMOTE: remote, SYNC_REAL_GIT: git, SYNC_DEST: destination,
      },
    })
  }
  const browse = (...args: string[]) => execFileSync(git, ['--git-dir=' + destination, ...args], { encoding: 'utf8' })
  return { sync, browse }
}

for (const host of ['https://github.com', 'https://git.example.test']) {
  test('selected files sync only to a currently private repository on ' + host, t => {
    const { sync, browse } = fixture(t, host)
    const preview = sync(['report.txt'])
    assert.equal(preview.status, 0, preview.stderr)
    assert.match(preview.stdout, /Preview complete/)
    assert.equal(browse('for-each-ref', '--format=%(refname)', 'refs/heads/').trim(), '')
    assert.match(sync(['report.txt'], 'false', true).stderr, /Choose a private/)
    assert.match(sync(['report.txt'], 'expires', true).stderr, /Choose a private/)
    assert.match(sync(['../secrets'], 'true', true).stderr, /top-level workspace filename/)
    const result = sync(['report.txt', 'notes final.txt'], 'true', true)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(browse('show', 'refs/heads/openborg/' + id + ':report.txt'), 'selected content for report.txt\n')
    assert.deepEqual(browse('ls-tree', '--name-only', 'refs/heads/openborg/' + id).trim().split('\n'), ['notes final.txt', 'report.txt'])
    assert.match(sync(['report.txt'], 'true', true).stdout, /unchanged/)
  })
}
