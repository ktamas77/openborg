'use strict'

const { existsSync, mkdirSync, rmSync, writeFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')

// The flag the app starts with at login: only the tray icon and the model keys, no window.
const hiddenFlag = '--hidden'

// Starts the app when the owner signs in. macOS and Windows keep login items themselves; Linux desktops read an
// XDG autostart entry, which Electron does not write.
function loginItem({ app, platform = process.platform, env = process.env, files = { existsSync, mkdirSync, rmSync, writeFileSync } }) {
  if (platform !== 'linux') {
    return {
      enabled: () => app.getLoginItemSettings({ args: [hiddenFlag] }).openAtLogin,
      set: on => app.setLoginItemSettings({ openAtLogin: on, args: [hiddenFlag] }),
    }
  }
  const folder = join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'autostart')
  const entry = join(folder, 'openborg-desktop.desktop')
  return {
    enabled: () => files.existsSync(entry),
    set(on) {
      if (!on) return files.rmSync(entry, { force: true })
      files.mkdirSync(folder, { recursive: true })
      files.writeFileSync(entry, [
        '[Desktop Entry]', 'Type=Application', 'Name=OpenBorg', 'Comment=Keeps the model keys for OpenBorg',
        // The desktop entry format quotes an argument with double quotes and escapes these characters inside them.
        'Exec="' + app.getPath('exe').replace(/(["`$\\])/g, '\\$1') + '" ' + hiddenFlag, 'X-GNOME-Autostart-enabled=true', '',
      ].join('\n'))
    },
  }
}

// Whether this start was a login start, which opens no window.
const startedHidden = (argv, app, platform = process.platform) =>
  argv.includes(hiddenFlag) || platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin === true

module.exports = { hiddenFlag, loginItem, startedHidden }
