import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { createReadStream, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'
import { waitFor } from './owner-client.mjs'

const desktop = fileURLToPath(new URL('../apps/desktop', import.meta.url))
const requireDesktop = createRequire(join(desktop, 'package.json'))
const { build } = requireDesktop('electron-builder')
const { releaseMetadata } = requireDesktop('./release-metadata.cjs')
const { signRelease } = requireDesktop('./update-signature.cjs')
const desktopFiles = requireDesktop('./package.json').build.files
const installed = requireDesktop('./package.json').version
const newer = '99.0.0'
const entitlements = join(desktop, 'entitlements.mac.plist')
// The rehearsal app has its own name and identity, so it shares no profile, cache or updater with an installed OpenBorg.
const name = 'openborg-update-rehearsal'
const appId = 'com.openborg.update-rehearsal'

// On a pull request the packager signs nothing, and the app keeps the signatures of the Electron it was made from,
// which no longer match. macOS then refuses both the app and its update. The rehearsal signs ad hoc, with no
// certificate or secret, so it has no reason to skip that.
process.env.CSC_FOR_PULL_REQUEST = 'true'

// The release key is a secret of the release workflow. The rehearsal signs with a key of its own, and the app it
// packages checks updates with that key's public half instead of the release key.
const { privateKey: rehearsalKey, publicKey: rehearsalPublicKey } = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
})

// Packages the desktop app as the rehearsal app, reading its updates from the local release.
async function packageApp(output, version, target, feed, keys) {
  await build({
    projectDir: desktop, publish: 'never', [{ darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform]]: [target],
    config: {
      appId, extraMetadata: { name, version }, directories: { output },
      files: [...desktopFiles.filter(file => file !== 'update-key.pem'), { from: keys, to: '.', filter: ['update-key.pem'] }],
      // A list replaces the project's own publisher instead of merging with it.
      publish: [{ provider: 'generic', url: feed }],
      // The signing tool reads these from the folder the test runs in, so name them in full.
      mac: { identity: '-', notarize: false, entitlements, entitlementsInherit: entitlements },
    },
  })
}

// How the rehearsal installs the app on each system, and finds what is installed. Linux and Windows install for the
// whole computer or the signed-in user, so they run only on a disposable CI runner.
const systems = {
  // An unsigned app can update itself on macOS once its signature names what may replace it.
  darwin: { installer: process.arch === 'arm64' ? 'mac-arm64.zip' : 'mac-x64.zip', built: 'dir', release: 'zip' },
  // The package installs through the first administrator prompt on the PATH, as on a desktop.
  linux: { installer: 'linux-amd64.deb', built: 'deb', release: 'deb' },
  windows: { installer: 'win-x64.exe', built: 'nsis', release: 'nsis' },
}
const system = systems[process.platform === 'win32' ? 'windows' : process.platform]
const ci = process.env.GITHUB_ACTIONS === 'true'

// A real update, start to finish, with the updater, the release metadata and the system's installer all doing their part.
test('the packaged desktop app updates itself from a release and keeps working when a download fails', {
  timeout: 900_000,
  skip: !system ? 'No update rehearsal for this system' : process.platform !== 'darwin' && !ci && 'The Linux and Windows rehearsals install system-wide and run on CI runners',
}, async t => {
  const work = await mkdtemp(join(tmpdir(), 'openborg-update-'))
  const release = join(work, 'release')
  let fault = 'missing'
  let electron
  const server = createServer(async (request, response) => {
    const file = new URL(request.url, 'http://release').pathname.slice(1)
    const size = fault !== 'missing' && /^[\w.-]+$/.test(file) && (await stat(join(release, file)).catch(() => undefined))?.size
    if (!size || (fault === 'unsigned' && file.endsWith('.sig'))) return void response.writeHead(404).end()
    response.writeHead(200, { 'content-length': size })
    const sent = createReadStream(join(release, file))
    if (file.endsWith(system.installer) && fault === 'damaged') sent.once('data', bytes => { bytes[0] ^= 1 })
    if (file.endsWith(system.installer) && fault === 'interrupted') sent.once('data', () => response.destroy())
    sent.pipe(response)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const keys = join(work, 'keys')
  await mkdir(keys)
  await writeFile(join(keys, 'update-key.pem'), rehearsalPublicKey)
  const feed = 'http://127.0.0.1:' + server.address().port
  const quietly = (command, args) => { try { execFileSync(command, args, { stdio: 'ignore' }) } catch { /* Nothing to do. */ } }
  let app // The installed app: where it is, how to read its version, whether it runs, and how to stop it.
  t.after(async () => {
    await electron?.close().catch(() => {})
    // The updated app starts again on its own, outside this test.
    if (app) quietly(...app.stop)
    server.closeAllConnections()
    server.close()
    // What the rehearsal app and the system's installer keep outside the work folder.
    if (process.platform === 'linux') quietly('sudo', ['dpkg', '--purge', name])
    if (process.platform === 'darwin') {
      for (const command of [['launchctl', 'remove', appId + '.ShipIt'], ['defaults', 'delete', appId]]) quietly(command[0], command.slice(1))
    }
    for (const folder of [work, ...(process.platform !== 'darwin' ? [] : ['Application Support/' + name, 'Caches/' + name + '-updater',
      'Caches/' + appId, 'Caches/' + appId + '.ShipIt', 'HTTPStorages/' + appId].map(kept => join(homedir(), 'Library', kept)))]) {
      await rm(folder, { recursive: true, force: true }).catch(() => {})
    }
  })

  // Installs the current version as an owner would.
  const output = join(work, 'installed')
  await packageApp(output, installed, system.built, feed, keys)
  if (process.platform === 'darwin') {
    const bundle = join(output, process.arch === 'arm64' ? 'mac-arm64' : 'mac', 'OpenBorg.app')
    // An installer build records where the app's updates come from. This build has no installer, so record it here.
    await writeFile(join(bundle, 'Contents/Resources/app-update.yml'), `provider: generic\nurl: ${feed}\nupdaterCacheDirName: ${name}-updater\n`)
    // macOS replaces an app only with one that meets the running app's own requirement. A released app requires its
    // publisher's certificate. This unsigned one would require its exact build, so it requires its identity instead.
    execFileSync('codesign', ['--force', '--sign', '-', '--options', 'runtime', '--entitlements', entitlements,
      '-r=designated => identifier "' + appId + '"', bundle])
    execFileSync('codesign', ['--verify', '--deep', '--strict', bundle])
    const executable = join(bundle, 'Contents/MacOS/OpenBorg')
    app = {
      executable, stop: ['pkill', ['-f', join(bundle, 'Contents')]],
      version: async () => (await readFile(join(bundle, 'Contents/Info.plist'), 'utf8')).match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)/)[1],
    }
  } else if (process.platform === 'linux') {
    // apt also installs the libraries the package depends on, as an owner's package manager does.
    execFileSync('sudo', ['apt-get', 'install', '-y', '-q', join(output, `OpenBorg-${installed}-${system.installer}`)], { stdio: 'inherit', env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } })
    const files = execFileSync('dpkg', ['-L', name], { encoding: 'utf8' }).split('\n')
    const executable = files.find(file => new RegExp(`^/opt/[^/]+/(${name}|openborg|OpenBorg)$`).test(file))
    assert.ok(executable, 'The package installs the app under /opt:\n' + files.join('\n'))
    app = {
      executable, stop: ['pkill', ['-f', dirname(executable) + '/']],
      version: async () => execFileSync('dpkg-query', ['-W', '-f=${Version}', name], { encoding: 'utf8' }).trim(),
    }
  } else {
    const folder = join(work, 'program')
    execFileSync(join(output, `OpenBorg-${installed}-${system.installer}`), ['/S', '/D=' + folder])
    // Windows reports a running program by its long path, and the temporary folder may be named in the short 8.3 form.
    const executable = join(realpathSync.native(folder), 'OpenBorg.exe')
    const powershell = command => execFileSync('powershell', ['-NoProfile', '-Command', command], { encoding: 'utf8' }).trim()
    app = {
      executable, stop: ['powershell', ['-NoProfile', '-Command', `Get-Process | Where-Object { $_.Path -like '${dirname(executable)}\\*' } | Stop-Process -Force`]],
      // Windows numbers a version with four parts.
      version: async () => powershell(`(Get-Item -LiteralPath '${executable}').VersionInfo.ProductVersion`).split('.').slice(0, 3).join('.'),
      running: () => powershell(`Get-Process | Where-Object { $_.Path -eq '${executable}' } | Select-Object -ExpandProperty Id`),
      // Where Windows says each OpenBorg runs from and is installed to, to explain an update that did not arrive.
      explain: () => powershell(`Get-Process | Where-Object { $_.ProcessName -like '*OpenBorg*' } | ForEach-Object { 'process ' + $_.Path }; ` +
        `Get-ChildItem HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall | Get-ItemProperty | Where-Object { $_.DisplayName -like '*OpenBorg*' } | ForEach-Object { 'installed ' + $_.DisplayVersion + ' at ' + $_.InstallLocation }; ` +
        `Get-ChildItem -Recurse -Filter OpenBorg.exe -Path $env:LOCALAPPDATA\\Programs, '${folder}' -ErrorAction SilentlyContinue | ForEach-Object { 'file ' + $_.FullName + ' ' + $_.VersionInfo.ProductVersion }`),
    }
  }
  assert.equal(await app.version(), installed)
  const running = () => {
    if (app.running) return app.running()
    try { return execFileSync('pgrep', ['-f', app.executable], { encoding: 'utf8' }).trim() } catch { return '' }
  }
  await packageApp(release, newer, system.release, feed, keys)
  // The release publishes installers for every platform. This Mac only reads its own.
  for (const other of ['mac-arm64.zip', 'mac-x64.zip', 'win-x64.exe', 'linux-amd64.deb']) {
    await writeFile(join(release, `OpenBorg-${newer}-${other}`), 'Not built in this rehearsal.', { flag: 'wx' }).catch(() => {})
  }
  releaseMetadata(release, newer)
  signRelease(release, newer, rehearsalKey)

  const profile = join(work, 'profile')
  // On Linux the updater installs the package through the first administrator prompt it finds on the PATH. Here it
  // says yes, as the owner would, through the password-free sudo of a CI runner.
  const linux = process.platform === 'linux'
  if (linux) {
    await mkdir(join(work, 'bin'))
    await writeFile(join(work, 'bin', 'pkexec'), '#!/bin/sh\n[ "$1" = --disable-internal-agent ] && shift\nexec sudo -n "$@"\n', { mode: 0o755 })
  }
  electron = await _electron.launch({
    executablePath: app.executable, args: ['--user-data-dir=' + profile, ...(linux ? ['--no-sandbox'] : [])],
    env: { ...process.env, ...(linux ? { PATH: join(work, 'bin') + ':' + process.env.PATH } : {}) },
  })
  const launcher = await electron.firstWindow()
  // What the updater says while it works, to explain a step that does not finish.
  const said = []
  for (const stream of [electron.process().stdout, electron.process().stderr]) stream.on('data', text => said.push(String(text)))
  // Answer the app's questions as an owner would, and keep its notifications off this computer's screen.
  await electron.evaluate(({ dialog, Notification }) => {
    globalThis.rehearsal = { asked: [], answers: [], details: [] }
    dialog.showMessageBox = async (...given) => {
      const options = given.at(-1)
      globalThis.rehearsal.asked.push(options.message)
      globalThis.rehearsal.details.push(options.detail)
      return { response: options.buttons.indexOf(globalThis.rehearsal.answers.shift()) }
    }
    Notification.prototype.show = () => {}
  })
  const choose = (...answers) => electron.evaluate(({ Menu }, given) => {
    globalThis.rehearsal.answers = given
    Menu.getApplicationMenu().getMenuItemById('update').click()
  }, answers)
  const asked = () => electron.evaluate(() => globalThis.rehearsal.asked.splice(0))
  const answered = (label, timeout) => waitFor(async () => (await electron.evaluate(() => globalThis.rehearsal.asked.length)) === 2, label, timeout)
    .catch(async error => {
      throw new Error(`${error.message}\nAsked: ${await asked().catch(() => 'nothing it could report')}\n${said.join('').slice(-4000)}`)
    })
  const offered = label => launcher.getByRole('button', { name: label, exact: true }).waitFor()

  await launcher.getByText('Version ' + installed, { exact: true }).waitFor()
  await offered('Check for Updates…')

  // A download that arrives damaged is not installed.
  fault = 'damaged'
  await choose('Update', 'Close')
  await answered('a damaged download to be refused')
  assert.deepEqual(await asked(), [`OpenBorg ${newer} is available`, 'Could not update OpenBorg'])
  await offered(`Update to ${newer}…`)

  // Neither is one that stops halfway.
  fault = 'interrupted'
  await choose('Update', 'Close')
  await answered('an interrupted download to be reported')
  assert.deepEqual(await asked(), [`OpenBorg ${newer} is available`, 'Could not update OpenBorg'])
  await offered(`Update to ${newer}…`)
  assert.equal(await app.version(), installed)

  // A whole download that the release did not sign is not installed either, though its digest matches.
  fault = 'unsigned'
  await choose('Update', 'Close')
  await answered('an unsigned download to be refused', 240_000)
  assert.deepEqual(await asked(), [`OpenBorg ${newer} is available`, 'Could not update OpenBorg'])
  await offered(`Update to ${newer}…`)
  const refusal = `OpenBorg ${newer} was published without a signature for OpenBorg-${newer}-${system.installer}. Nothing was installed.`
  assert.ok((await electron.evaluate(() => globalThis.rehearsal.details.at(-1))).startsWith(refusal), 'The owner hears why')

  // The whole download is checked, handed to macOS, and waits for the owner.
  fault = undefined
  await choose('Update', 'Later')
  await answered('the update to download', 240_000)
  assert.deepEqual(await asked(), [`OpenBorg ${newer} is available`, `OpenBorg ${newer} is ready to install`])
  await offered(`Restart to Update to ${newer}`)
  assert.ok(running(), 'The app keeps running until the owner restarts it')

  // Restarting installs the new version in place and opens it again.
  const closed = electron.waitForEvent('close')
  await choose('Restart Now').catch(() => {}) // The app may quit before it answers.
  await closed
  await waitFor(async () => await app.version() === newer && running(), 'the new version to be installed and started', 180_000)
    .catch(async error => {
      const seen = { version: await app.version().catch(String), running: running(), system: app.explain?.() }
      throw new Error(`${error.message}\n${JSON.stringify(seen, null, 1)}\n${said.join('').slice(-4000)}`)
    })
})
