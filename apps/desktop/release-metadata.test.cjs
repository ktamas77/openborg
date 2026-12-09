'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const test = require('node:test')
const { MacUpdater } = require('electron-updater/out/MacUpdater')
const { findFile, parseUpdateInfo, resolveFiles } = require('electron-updater/out/providers/Provider')
const { releaseMetadata } = require('./release-metadata.cjs')

function release(t, names) {
  const folder = mkdtempSync(join(tmpdir(), 'openborg-release-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  for (const name of names) writeFileSync(join(folder, name), 'installer ' + name)
  return folder
}
const installers = ['mac-arm64.zip', 'mac-x64.zip', 'mac-arm64.dmg', 'mac-x64.dmg', 'win-x64.exe', 'linux-amd64.deb']
  .map(name => 'OpenBorg-1.18.0-' + name)
const base = new URL('https://github.com/ktamas77/openborg/releases/download/v1.18.0/')

// The updater's own code reads what the release publishes, so a change on either side that breaks updates fails here.
test('desktop release metadata gives each platform its installer and digest', t => {
  const folder = release(t, installers)
  assert.deepEqual(releaseMetadata(folder, '1.18.0', new Date('2026-12-09T10:00:00Z')), ['latest-mac.yml', 'latest.yml', 'latest-linux.yml'])
  const read = file => {
    const info = parseUpdateInfo(readFileSync(join(folder, file), 'utf8'), file, new URL(file, base))
    assert.equal(info.version, '1.18.0')
    assert.equal(info.releaseDate, '2026-12-09T10:00:00.000Z')
    for (const entry of info.files) {
      const bytes = readFileSync(join(folder, entry.url))
      assert.equal(entry.sha512, createHash('sha512').update(bytes).digest('base64'))
      assert.equal(entry.size, bytes.length)
    }
    return resolveFiles(info, base)
  }
  const mac = read('latest-mac.yml')
  // An Apple silicon Mac takes its own build, and an Intel Mac is never offered it.
  assert.equal(findFile(MacUpdater.filterFilesForArch(mac, true), 'zip', ['pkg', 'dmg']).url.href, base + 'OpenBorg-1.18.0-mac-arm64.zip')
  assert.equal(findFile(MacUpdater.filterFilesForArch(mac, false), 'zip', ['pkg', 'dmg']).url.href, base + 'OpenBorg-1.18.0-mac-x64.zip')
  assert.equal(findFile(read('latest.yml'), 'exe').url.href, base + 'OpenBorg-1.18.0-win-x64.exe')
  assert.equal(findFile(read('latest-linux.yml'), 'deb', ['AppImage', 'rpm', 'pacman']).url.href, base + 'OpenBorg-1.18.0-linux-amd64.deb')
})

test('desktop release metadata refuses a release that would leave a platform without updates', t => {
  const folder = release(t, installers.filter(name => !name.endsWith('mac-x64.zip')))
  assert.throws(() => releaseMetadata(folder, '1.18.0'), /^Error: The release has no OpenBorg-1\.18\.0-mac-x64\.zip\.$/)
  assert.throws(() => releaseMetadata(folder, 'v1.18.0'), /^Error: Expected a release version such as 1\.2\.3\.$/)
  // A preview release is named for its whole version.
  assert.throws(() => releaseMetadata(folder, '1.18.0-rc.1'), /^Error: The release has no OpenBorg-1\.18\.0-rc\.1-mac-arm64\.zip\.$/)
})
