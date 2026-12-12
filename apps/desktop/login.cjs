'use strict'

const { existsSync, mkdirSync, rmSync, writeFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { posix } = require('node:path')

// The flag the app starts with at login: only the tray icon and the model keys, no window.
const hiddenFlag = '--hidden'

// Linux desktops start what an XDG autostart entry in this folder names when the owner signs in. Electron does not
// write them.
const autostartFile = (name, env = process.env, home = homedir()) =>
  posix.join(env.XDG_CONFIG_HOME || posix.join(home, '.config'), 'autostart', name + '.desktop')

// An XDG autostart entry that runs a command. The desktop entry format quotes an argument with double quotes and
// escapes these characters inside them.
const autostartEntry = ({ name, comment, command }) => [
  '[Desktop Entry]', 'Type=Application', 'Name=' + name, ...(comment ? ['Comment=' + comment] : []),
  'Exec=' + command.map(arg => '"' + arg.replace(/(["`$\\])/g, '\\$1') + '"').join(' '), 'X-GNOME-Autostart-enabled=true', '',
].join('\n')

// Starts the app when the owner signs in. macOS and Windows keep login items themselves; Linux desktops read an
// XDG autostart entry.
function loginItem({ app, platform = process.platform, env = process.env, files = { existsSync, mkdirSync, rmSync, writeFileSync } }) {
  if (platform !== 'linux') {
    return {
      enabled: () => app.getLoginItemSettings({ args: [hiddenFlag] }).openAtLogin,
      set: on => app.setLoginItemSettings({ openAtLogin: on, args: [hiddenFlag] }),
    }
  }
  const entry = autostartFile('openborg-desktop', env)
  return {
    enabled: () => files.existsSync(entry),
    set(on) {
      if (!on) return files.rmSync(entry, { force: true })
      files.mkdirSync(posix.dirname(entry), { recursive: true })
      files.writeFileSync(entry, autostartEntry({ name: 'OpenBorg', comment: 'Keeps the model keys for OpenBorg', command: [app.getPath('exe'), hiddenFlag] }))
    },
  }
}

// Whether this start was a login start, which opens no window.
const startedHidden = (argv, app, platform = process.platform) =>
  argv.includes(hiddenFlag) || platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin === true

module.exports = { autostartEntry, autostartFile, hiddenFlag, loginItem, startedHidden }
