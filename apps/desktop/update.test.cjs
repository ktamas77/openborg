'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const test = require('node:test')
const { updateLabel, watchUpdates } = require('./update.cjs')

// A stand-in for the updater: it records what the app asks for, and the test plays the release's part.
function setup(answers = [], verify = async () => {}, platform = 'darwin') {
  const updater = Object.assign(new EventEmitter(), {
    calls: [],
    checkForUpdates() { this.calls.push('check'); return this.checked ?? Promise.resolve({}) },
    downloadUpdate() { this.calls.push('download'); return Promise.resolve([]) },
    quitAndInstall() { this.calls.push('install') },
  })
  const seen = { dialogs: [], notices: [], opened: [], states: [] }
  const updates = watchUpdates({
    updater, version: '1.17.0',
    dialog: async options => { seen.dialogs.push(options); return { response: options.buttons.indexOf(answers.shift() ?? options.buttons.at(-1)) } },
    notify: (notice, click) => seen.notices.push({ ...notice, click }),
    open: address => seen.opened.push(address),
    show: state => seen.states.push(state),
    verify: async info => { seen.verified = [...seen.verified ?? [], info]; return verify(info) },
    platform,
  })
  return { updater, updates, seen }
}
const settle = () => new Promise(resolve => setImmediate(resolve))

test('desktop never downloads an update on its own', async () => {
  const { updater, updates, seen } = setup()
  assert.equal(updater.autoDownload, false)
  await updates.check()
  updater.emit('update-available', { version: '1.18.0' })
  await settle()
  assert.deepEqual(updater.calls, ['check'])
  assert.deepEqual(updates.state(), { phase: 'available', version: '1.18.0' })
  assert.equal(seen.dialogs.length, 0)
  assert.deepEqual(seen.notices.map(notice => notice.title), ['OpenBorg 1.18.0 is available'])
  // A later check finds the same version and does not announce it again.
  await updates.check()
  updater.emit('update-available', { version: '1.18.0' })
  assert.equal(seen.notices.length, 1)
})

test('desktop updates and restarts only when the owner chooses to', async () => {
  const { updater, updates, seen } = setup(['Update', 'Restart Now'])
  updater.emit('update-available', { version: '1.18.0' })
  seen.notices[0].click()
  await settle()
  assert.match(seen.dialogs[0].detail, /^You have 1\.17\.0\. /)
  assert.deepEqual(updater.calls, ['download'])
  updater.emit('download-progress', { percent: 41.6 })
  assert.deepEqual(updates.state(), { phase: 'downloading', version: '1.18.0', percent: 42 })
  assert.equal(updateLabel(updates.state()), 'Downloading 1.18.0… 42%')
  // Choosing the menu item again while it downloads starts nothing new, and neither does the next scheduled check.
  await updates.act()
  await updates.check()
  updater.emit('download-progress', { percent: 42.2 })
  assert.deepEqual(updater.calls, ['download'])
  assert.equal(seen.states.length, 3)
  updater.emit('update-downloaded', { version: '1.18.0' })
  await settle()
  assert.equal(seen.dialogs[1].message, 'OpenBorg 1.18.0 is ready to install')
  assert.deepEqual(updater.calls, ['download', 'install'])
})

test('desktop waits when the owner chooses later, and shows the release notes on request', async () => {
  const { updater, updates, seen } = setup(['Release Notes', 'Later', 'Update', 'Later'])
  updater.emit('update-available', { version: '1.18.0' })
  await updates.act()
  assert.deepEqual(seen.opened, ['https://github.com/ktamas77/openborg/releases/tag/v1.18.0'])
  await updates.act()
  assert.deepEqual(updater.calls, [])
  assert.equal(updateLabel(updates.state()), 'Update to 1.18.0…')
  await updates.act()
  updater.emit('update-downloaded', { version: '1.18.0' })
  await settle()
  // Downloaded and declined: nothing installs until the owner restarts or quits.
  assert.deepEqual(updater.calls, ['download'])
  assert.equal(updateLabel(updates.state()), 'Restart to Update to 1.18.0')
})

test('desktop answers a check the owner asked for', async () => {
  const { updater, updates, seen } = setup()
  assert.equal(updateLabel(updates.state()), 'Check for Updates…')
  await updates.act()
  updater.emit('update-not-available', { version: '1.17.0' })
  await settle()
  assert.deepEqual(seen.dialogs.map(dialog => dialog.message), ['OpenBorg is up to date'])
  // A copy that runs from source has no updater to ask.
  updater.checked = Promise.resolve(null)
  await updates.act()
  assert.equal(seen.dialogs[1].message, 'This copy of OpenBorg does not update itself')
})

test('desktop keeps the current app usable when a check or a download fails', async () => {
  const { updater, updates, seen } = setup(['Update', 'Open Releases Page'])
  // A failed check in the background says nothing.
  updater.checked = Promise.reject(new Error('net::ERR_INTERNET_DISCONNECTED'))
  await updates.check()
  updater.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'))
  await settle()
  assert.equal(seen.dialogs.length, 0)
  // A download the owner started reports the failure and offers the update again.
  updater.emit('update-available', { version: '1.18.0' })
  await updates.act()
  updater.emit('error', new Error('sha512 checksum mismatch, expected abc, got def\n    at Stack'))
  await settle()
  assert.equal(seen.dialogs[1].message, 'Could not update OpenBorg')
  assert.match(seen.dialogs[1].detail, /^sha512 checksum mismatch, expected abc, got def\n\nThis version keeps working\./)
  assert.deepEqual(seen.opened, ['https://github.com/ktamas77/openborg/releases'])
  assert.deepEqual(updates.state(), { phase: 'available', version: '1.18.0' })
  assert.deepEqual(updater.calls, ['check', 'download'])
})

test('desktop installs a download only after its signature was checked, and never just because the app quits', async () => {
  const { updater, updates, seen } = setup(['Update', 'Later'])
  assert.equal(updater.autoInstallOnAppQuit, false)
  updater.emit('update-available', { version: '1.18.0' })
  await updates.act()
  updater.emit('update-downloaded', { version: '1.18.0', downloadedFile: '/cache/OpenBorg-1.18.0-win-x64.exe' })
  await settle()
  assert.deepEqual(seen.verified, [{ version: '1.18.0', downloadedFile: '/cache/OpenBorg-1.18.0-win-x64.exe' }])
  assert.equal(updates.state().phase, 'ready')
  assert.match(seen.dialogs.at(-1).detail, /now or later from the OpenBorg menu/)
})

test('desktop refuses a download without OpenBorg’s signature, says why, and keeps the current version', async () => {
  const { updater, updates, seen } = setup(['Update', 'Close'], async () => { throw new Error('The download of OpenBorg 1.18.0 does not carry OpenBorg’s signature. Nothing was installed.') })
  updater.emit('update-available', { version: '1.18.0' })
  await updates.act()
  updater.emit('update-downloaded', { version: '1.18.0', downloadedFile: '/cache/OpenBorg-1.18.0-linux-amd64.deb' })
  await settle()
  await settle()
  assert.ok(!updater.calls.includes('install'))
  assert.deepEqual(updates.state(), { phase: 'available', version: '1.18.0' })
  const shown = seen.dialogs.at(-1)
  assert.deepEqual([shown.type, shown.message], ['error', 'Could not update OpenBorg'])
  assert.match(shown.detail, /^The download of OpenBorg 1\.18\.0 does not carry OpenBorg’s signature\. Nothing was installed\.\n\nThis version keeps working\./)
  // The menu offers the update again, and choosing it downloads again rather than installing what was refused.
  assert.equal(updateLabel(updates.state()), 'Update to 1.18.0…')
})

test('desktop says so when the system refuses to install the update after the owner chose to restart', async () => {
  const { updater, updates, seen } = setup(['Update', 'Restart Now', 'Close', 'Restart Now', 'Close'])
  updater.emit('update-available', { version: '1.18.0' })
  await updates.act()
  updater.emit('update-downloaded', { version: '1.18.0' })
  await settle()
  assert.deepEqual(updater.calls, ['download', 'install'])
  // Squirrel.Mac refuses an app whose signature does not satisfy the installed copy's, as for a copy built locally.
  updater.emit('error', new Error('Code signature at URL file:///cache/OpenBorg.app/ did not pass validation: code failed to satisfy specified code requirement(s)'))
  await settle()
  const shown = seen.dialogs.at(-1)
  assert.deepEqual([shown.type, shown.message], ['error', 'Could not update OpenBorg'])
  // macOS's own reason comes first, and a locally built copy is one possible cause, not the diagnosis.
  assert.match(shown.detail, /^Code signature at URL file:\/\/\/cache\/OpenBorg\.app\/ did not pass validation: code failed to satisfy specified code requirement\(s\)\n\n/)
  assert.match(shown.detail, /A copy of OpenBorg built on this computer, rather than installed from an official release, fails this check; so does a damaged download\. Download the installer from the releases page/)
  assert.doesNotMatch(shown.detail, /this copy of OpenBorg was not installed/)
  assert.equal(updates.state().phase, 'ready')
  // Any other failure after the restart is reported with its own message.
  await updates.act()
  updater.emit('error', new Error('ShipIt could not be launched'))
  await settle()
  assert.match(seen.dialogs.at(-1).detail, /^ShipIt could not be launched\n\nThis version keeps working\./)
})

test('desktop keeps macOS\'s reason when an official update fails its integrity check, and gives macOS advice only on macOS', async () => {
  // Squirrel.Mac reports a damaged sealed resource with the same signature validation error as a foreign signature.
  const damaged = 'Code signature at URL file:///cache/OpenBorg.app/ did not pass validation: a sealed resource is missing or invalid'
  const restartAndFail = async platform => {
    const { updater, updates, seen } = setup(['Update', 'Restart Now', 'Close'], async () => {}, platform)
    updater.emit('update-available', { version: '1.18.0' })
    await updates.act()
    updater.emit('update-downloaded', { version: '1.18.0' })
    await settle()
    updater.emit('error', new Error(damaged + '\nmore detail'))
    await settle()
    return seen.dialogs.at(-1).detail
  }
  const mac = await restartAndFail('darwin')
  assert.ok(mac.startsWith(damaged + '\n\n'), mac)
  assert.match(mac, /so does a damaged download/)
  assert.doesNotMatch(mac, /more detail/)
  for (const platform of ['win32', 'linux']) {
    assert.equal(await restartAndFail(platform), damaged + '\n\nThis version keeps working. You can also download the installer from the releases page.')
  }
})
