import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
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
    projectDir: desktop, publish: 'never', mac: [target],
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

// A real update, start to finish, with the updater, the release metadata and macOS's installer all doing their part.
// It runs on macOS because an unsigned app can update itself there once its signature names what may replace it.
test('the packaged desktop app updates itself from a release and keeps working when a download fails', {
  timeout: 600_000, skip: process.platform !== 'darwin' && 'The update rehearsal runs on macOS',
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
    if (file.endsWith('.zip') && fault === 'damaged') sent.once('data', bytes => { bytes[0] ^= 1 })
    if (file.endsWith('.zip') && fault === 'interrupted') sent.once('data', () => response.destroy())
    sent.pipe(response)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const keys = join(work, 'keys')
  await mkdir(keys)
  await writeFile(join(keys, 'update-key.pem'), rehearsalPublicKey)
  const feed = 'http://127.0.0.1:' + server.address().port
  const app = join(work, 'installed', process.arch === 'arm64' ? 'mac-arm64' : 'mac', 'OpenBorg.app')
  const running = () => {
    try { return execFileSync('pgrep', ['-f', join(app, 'Contents/MacOS/OpenBorg')], { encoding: 'utf8' }).trim() } catch { return '' }
  }
  t.after(async () => {
    await electron?.close().catch(() => {})
    // The updated app starts again on its own, outside this test.
    try { execFileSync('pkill', ['-f', join(app, 'Contents')]) } catch { /* It is not running. */ }
    server.closeAllConnections()
    server.close()
    // What the rehearsal app and the macOS installer keep outside the work folder.
    for (const command of [['launchctl', 'remove', appId + '.ShipIt'], ['defaults', 'delete', appId]]) {
      try { execFileSync(command[0], command.slice(1), { stdio: 'ignore' }) } catch { /* There is nothing to remove. */ }
    }
    for (const folder of [work, ...['Application Support/' + name, 'Caches/' + name + '-updater', 'Caches/' + appId,
      'Caches/' + appId + '.ShipIt', 'HTTPStorages/' + appId].map(kept => join(homedir(), 'Library', kept))]) {
      await rm(folder, { recursive: true, force: true })
    }
  })

  await packageApp(join(work, 'installed'), installed, 'dir', feed, keys)
  // An installer build records where the app's updates come from. This build has no installer, so record it here.
  await writeFile(join(app, 'Contents/Resources/app-update.yml'), `provider: generic\nurl: ${feed}\nupdaterCacheDirName: ${name}-updater\n`)
  // macOS replaces an app only with one that meets the running app's own requirement. A released app requires its
  // publisher's certificate. This unsigned one would require its exact build, so it requires its identity instead.
  execFileSync('codesign', ['--force', '--sign', '-', '--options', 'runtime', '--entitlements', entitlements,
    '-r=designated => identifier "' + appId + '"', app])
  execFileSync('codesign', ['--verify', '--deep', '--strict', app])
  await packageApp(release, newer, 'zip', feed, keys)
  // The release publishes installers for every platform. This Mac only reads its own.
  for (const other of ['mac-arm64.zip', 'mac-x64.zip', 'win-x64.exe', 'linux-amd64.deb']) {
    await writeFile(join(release, `OpenBorg-${newer}-${other}`), 'Not built in this rehearsal.', { flag: 'wx' }).catch(() => {})
  }
  releaseMetadata(release, newer)
  signRelease(release, newer, rehearsalKey)

  const profile = join(work, 'profile')
  electron = await _electron.launch({ executablePath: join(app, 'Contents/MacOS/OpenBorg'), args: ['--user-data-dir=' + profile] })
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
  assert.match(await readFile(join(app, 'Contents/Info.plist'), 'utf8'), new RegExp(`<string>${installed.replaceAll('.', '\\.')}</string>`))

  // A whole download that the release did not sign is not installed either, though its digest matches.
  fault = 'unsigned'
  await choose('Update', 'Close')
  await answered('an unsigned download to be refused', 240_000)
  assert.deepEqual(await asked(), [`OpenBorg ${newer} is available`, 'Could not update OpenBorg'])
  await offered(`Update to ${newer}…`)
  assert.match(await electron.evaluate(() => globalThis.rehearsal.details.at(-1)), new RegExp(`^OpenBorg ${newer.replaceAll('.', '\\.')} was published without a signature for OpenBorg-${newer.replaceAll('.', '\\.')}-mac-(arm64|x64)\\.zip\\. Nothing was installed\\.`))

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
  await waitFor(async () => (await readFile(join(app, 'Contents/Info.plist'), 'utf8')).includes(`<string>${newer}</string>`) && running(),
    'the new version to be installed and started', 120_000)
})
