import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (name: string) => readFileSync(new URL('../' + name, import.meta.url), 'utf8')
// Each version's heading and the line below it, which holds its date and, when it was published, its release.
const versions = [...read('CHANGELOG.md').matchAll(/^## (.+)\n\n(.*)$/gm)].map(([, version, below]) => ({ version, below }))
const order = (version: string) => version.split('.').map(Number).reduce((sum, part) => sum * 1000 + part, 0)

test('the changelog has a section for the version being built', () => {
  assert.equal(versions[0].version, JSON.parse(read('package.json')).version, 'Add a section for the new version at the top of CHANGELOG.md')
})

test('every version in the changelog says when it reached main, newest first, and links its own release', () => {
  assert.ok(versions.length >= 54)
  for (const [index, { version, below }] of versions.entries()) {
    assert.match(version, /^\d+\.\d+\.\d+$/)
    const [, date, , release] = below.match(/^(\d{4}-\d{2}-\d{2})( · \[(?:Release|Pre-release) v([\d.]+)\]\(https:\/\/github\.com\/ktamas77\/openborg\/releases\/tag\/v\3\))?$/)
      ?? assert.fail(version + ' needs its date under the heading, and its release link in the form the others have: ' + below)
    assert.ok(!Number.isNaN(Date.parse(date)), version + ': ' + date)
    if (release) assert.equal(release, version, 'A version links the release of its own number')
    const older = versions[index + 1]
    if (!older) continue
    assert.ok(order(version) > order(older.version), version + ' is listed above ' + older.version)
    assert.ok(date >= older.below.slice(0, 10), version + ' is dated before the older ' + older.version)
  }
})
