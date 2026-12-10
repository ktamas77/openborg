'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { join } = require('node:path')
const { loginItem, startedHidden } = require('./login.cjs')

test('on Linux the app starts at login through an XDG autostart entry', () => {
  const files = new Map()
  const fake = {
    existsSync: path => files.has(path), mkdirSync() {}, rmSync: path => files.delete(path),
    writeFileSync: (path, text) => files.set(path, text),
  }
  const app = { getPath: () => '/opt/OpenBorg/openborg "desktop"' }
  const login = loginItem({ app, platform: 'linux', env: { XDG_CONFIG_HOME: '/home/owner/.config' }, files: fake })
  assert.equal(login.enabled(), false)
  login.set(true)
  const entry = files.get(join('/home/owner/.config', 'autostart', 'openborg-desktop.desktop'))
  assert.match(entry, /^\[Desktop Entry\]\nType=Application\nName=OpenBorg\n/)
  assert.match(entry, /^Exec="\/opt\/OpenBorg\/openborg \\"desktop\\"" --hidden$/m)
  assert.equal(login.enabled(), true)
  login.set(false)
  assert.equal(login.enabled(), false)
})

test('on macOS and Windows the system keeps the login item, started hidden', () => {
  const calls = []
  const app = { getLoginItemSettings: options => (calls.push(['get', options]), { openAtLogin: true }), setLoginItemSettings: options => calls.push(['set', options]) }
  const login = loginItem({ app, platform: 'win32' })
  assert.equal(login.enabled(), true)
  login.set(false)
  assert.deepEqual(calls, [['get', { args: ['--hidden'] }], ['set', { openAtLogin: false, args: ['--hidden'] }]])
  assert.equal(startedHidden(['openborg', '--hidden'], app, 'win32'), true)
  assert.equal(startedHidden(['openborg'], { getLoginItemSettings: () => ({ wasOpenedAtLogin: true }) }, 'darwin'), true)
  assert.equal(startedHidden(['openborg'], { getLoginItemSettings: () => ({ wasOpenedAtLogin: false }) }, 'darwin'), false)
})
