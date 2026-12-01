import assert from 'node:assert/strict'
import { test } from 'node:test'
import { desktopReleasesUrl, selectDesktopDownloads } from '../apps/control/desktop-downloads.ts'

function release(tag: string, published: string) {
  const names = ['mac-arm64.dmg', 'mac-x64.dmg', 'win-x64.exe', 'linux-amd64.deb']
    .map(suffix => 'OpenBorg-' + tag.slice(1) + '-' + suffix).concat('SHA256SUMS')
  return { tag_name: tag, published_at: published, draft: false, prerelease: true, assets: names.map(name => ({
    name, size: 100, state: 'uploaded', browser_download_url: desktopReleasesUrl + '/download/' + tag + '/' + name,
  })) }
}

test('desktop downloads select the newest published and complete GitHub release', () => {
  const older = release('v0.8.0', '2026-01-01T00:00:00Z')
  const newest = release('v0.9.0', '2026-02-01T00:00:00Z')
  const partial = release('v0.10.0', '2026-03-01T00:00:00Z')
  partial.assets.pop()
  const draft = { ...release('v0.11.0', '2026-04-01T00:00:00Z'), draft: true }
  const ready = selectDesktopDownloads([older, draft, newest, partial])
  assert.equal(ready?.version, 'v0.9.0')
  assert.equal(ready?.installers.length, 4)
  assert.equal(ready?.checksumsUrl, desktopReleasesUrl + '/download/v0.9.0/SHA256SUMS')
})

test('desktop downloads reject external URLs and assets still processing', () => {
  const external = release('v0.8.0', '2026-01-01T00:00:00Z')
  external.assets[0].browser_download_url = 'https://example.com/installer.dmg'
  const processing = release('v0.9.0', '2026-02-01T00:00:00Z')
  processing.assets[0].state = 'new'
  assert.equal(selectDesktopDownloads([external, processing]), undefined)
})

test('desktop downloads prefer the latest complete stable release over a newer preview', () => {
  const stable = { ...release('v1.0.0', '2026-03-01T00:00:00Z'), prerelease: false }
  const preview = release('v1.1.0-rc.1', '2026-04-01T00:00:00Z')
  const complete = selectDesktopDownloads([preview, stable])
  assert.equal(complete?.version, 'v1.0.0')
  assert.equal(complete?.preview, false)
  stable.assets.pop()
  assert.equal(selectDesktopDownloads([preview, stable])?.version, 'v1.1.0-rc.1')
})
