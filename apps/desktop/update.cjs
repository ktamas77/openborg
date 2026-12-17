'use strict'

const { releases } = require('./update-signature.cjs')

// What the menu item and the launcher button offer in each state.
function updateLabel(state) {
  if (state.phase === 'available') return `Update to ${state.version}…`
  if (state.phase === 'downloading') return `Downloading ${state.version}… ${state.percent}%`
  if (state.phase === 'ready') return `Restart to Update to ${state.version}`
  return 'Check for Updates…'
}

// Keeps the installed app current. It checks the official OpenBorg releases, tells the owner when a newer version is
// out, and downloads and installs it only when they choose to. `show` receives every new state for the menu and the
// launcher. `dialog` asks the owner and resolves to the button they chose, `notify` shows a system notification, and
// `open` hands an address to the system browser. `verify` checks a downloaded installer and throws when it may not
// be installed.
function watchUpdates({ updater, version, dialog, notify, open, show, verify, platform = process.platform }) {
  let state = { phase: 'idle' }
  let asked = false // The owner started this check or download, so they hear how it ends.
  let announced // The version a notification has already announced.
  const set = next => { state = next; show(state) }
  const firstLine = error => String(error?.message ?? error).split('\n')[0].slice(0, 300)

  updater.autoDownload = false
  // A download installs only after `verify` accepted it, so quitting the app does not install it by itself.
  updater.autoInstallOnAppQuit = false
  // Releases carry whole installers and no block maps, so there is nothing to patch from.
  updater.disableDifferentialDownload = true

  async function finish() {
    const { response } = await dialog({
      type: 'info', message: `OpenBorg ${state.version} is ready to install`,
      detail: 'Restart the app to finish updating, now or later from the OpenBorg menu. Your agents keep running.',
      buttons: ['Restart Now', 'Later'], defaultId: 0, cancelId: 1,
    })
    if (response !== 0) return
    // The owner chose to restart, so they hear if the system refuses to install the update and the app stays open.
    asked = true
    updater.quitAndInstall()
  }

  async function offer() {
    const { response } = await dialog({
      type: 'info', message: `OpenBorg ${state.version} is available`,
      detail: `You have ${version}. The update comes from the official OpenBorg release and installs when the app restarts. Your agents keep running.`,
      buttons: ['Update', 'Release Notes', 'Later'], defaultId: 0, cancelId: 2,
    })
    if (response === 1) return open(`${releases}/tag/v${state.version}`)
    if (response !== 0 || state.phase !== 'available') return undefined
    asked = true
    set({ phase: 'downloading', version: state.version, percent: 0 })
    return updater.downloadUpdate().catch(() => {}) // The error event reports it.
  }

  function check(manual = false) {
    // A download or a downloaded update is already under way. It finishes first.
    if (state.phase === 'downloading' || state.phase === 'ready') return Promise.resolve()
    asked ||= manual
    return Promise.resolve().then(() => updater.checkForUpdates()).then(async result => {
      if (result || !manual) return
      asked = false
      await dialog({
        type: 'info', message: 'This copy of OpenBorg does not update itself',
        detail: 'Install OpenBorg from an official release to get updates.', buttons: ['OK'],
      })
    }).catch(() => {}) // The error event reports it.
  }

  updater.on('update-available', info => {
    const manual = asked
    asked = false
    set({ phase: 'available', version: info.version })
    if (manual) return void offer()
    if (announced === info.version) return
    announced = info.version
    notify({ title: `OpenBorg ${info.version} is available`, body: 'Click to update, or choose Update in the OpenBorg menu.' }, () => void act())
  })
  updater.on('update-not-available', () => {
    const manual = asked
    asked = false
    if (manual) void dialog({ type: 'info', message: 'OpenBorg is up to date', detail: `Version ${version} is the latest release.`, buttons: ['OK'] })
  })
  updater.on('download-progress', progress => {
    const percent = Math.round(progress.percent)
    if (state.phase === 'downloading' && percent !== state.percent) set({ ...state, percent })
  })
  updater.on('update-downloaded', async info => {
    // An installer without OpenBorg's signature is not installed, and the owner, who chose to download it, hears why.
    try {
      await verify(info)
    } catch (error) {
      return void failed(error, true)
    }
    asked = false
    set({ phase: 'ready', version: info.version })
    void finish()
  })
  updater.on('error', error => void failed(error, asked))
  async function failed(error, manual) {
    asked = false
    // The current app is untouched, so the owner can try again or install by hand.
    if (state.phase === 'downloading') set({ phase: 'available', version: state.version })
    if (!manual) return
    // Before it installs an update, macOS checks that the new app carries the installed app's signature and that its
    // contents are intact. A copy built on this computer, whose signature no release matches, is one reason it refuses,
    // and a damaged download is another, so the owner reads macOS's own reason with both.
    const signature = platform === 'darwin' && /code requirement|did not pass validation|code signature/i.test(String(error?.message ?? error))
    const { response } = await dialog({
      type: 'error', message: 'Could not update OpenBorg',
      detail: firstLine(error) + '\n\n' + (signature
        ? 'macOS installs an update only when its signature and contents check out. A copy of OpenBorg built on this computer, rather than installed from an official release, fails this check; so does a damaged download. Download the installer from the releases page and install it; later updates then install from inside the app.\n\nThis version keeps working.'
        : 'This version keeps working. You can also download the installer from the releases page.'),
      buttons: ['Open Releases Page', 'Close'], defaultId: 1, cancelId: 1,
    })
    if (response === 0) open(releases)
  }

  // What the menu item and the launcher button do.
  function act() {
    if (state.phase === 'idle') return check(true)
    if (state.phase === 'available') return offer()
    if (state.phase === 'ready') return finish()
    return undefined
  }

  return { act, check, state: () => state }
}

module.exports = { updateLabel, watchUpdates }
