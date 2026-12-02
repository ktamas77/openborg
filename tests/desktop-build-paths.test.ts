import './scratch-git-env.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'

const classifier = resolve('bin/needs-desktop-build')

test('desktop CI skips docs and builds when packaging or installed runtime inputs change', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'openborg-desktop-ci-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('config', 'user.name', 'OpenBorg Test')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'commit.gpgsign', 'false')
  git('commit', '-q', '--allow-empty', '-m', 'Base')
  const base = git('rev-parse', 'HEAD')
  const desktop = (from: string) =>
    execFileSync('bash', [classifier, from], { cwd, encoding: 'utf8' }).trim()

  for (const [file, expected] of [
    ['README.md', 'false'],
    ['docs/ROADMAP.md', 'false'],
    ['apps/desktop/package.json', 'true'],
    ['apps/web/desktop.tsx', 'true'],
    ['package-lock.json', 'true'],
    ['tests/desktop.test.mjs', 'true'],
    ['.github/workflows/desktop.yml', 'true'],
  ]) {
    const previous = git('rev-parse', 'HEAD')
    const path = join(cwd, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, file)
    git('add', '--', file)
    git('commit', '-q', '-m', file)
    assert.equal(desktop(previous), expected, file)
  }

  assert.equal(desktop(base), 'true', 'Mixed changes over multiple commits')
  assert.equal(desktop('0'.repeat(40)), 'true', 'Missing push base')
  const previous = git('rev-parse', 'HEAD')
  git('mv', 'apps/desktop/package.json', 'docs/retired-desktop.json')
  git('commit', '-q', '-m', 'Move a build input outside its original path')
  assert.equal(desktop(previous), 'true', 'Removed inputs require rebuilding')
})
