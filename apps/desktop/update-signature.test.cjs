'use strict'

const assert = require('node:assert/strict')
const { generateKeyPairSync } = require('node:crypto')
const { mkdtempSync, readFileSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const test = require('node:test')
const { checkDownload, checkInstaller, installers, signRelease } = require('./update-signature.cjs')

const pem = key => key.export({ type: key.type === 'private' ? 'pkcs8' : 'spki', format: 'pem' })
const pair = () => { const { privateKey, publicKey } = generateKeyPairSync('ed25519'); return { privateKey: pem(privateKey), publicKey: pem(publicKey) } }
// A release folder with an installer of each platform, holding different bytes.
function release(version) {
  const folder = mkdtempSync(join(tmpdir(), 'openborg-signature-'))
  for (const installer of installers) writeFileSync(join(folder, `OpenBorg-${version}-${installer}`), 'installer ' + installer + ' ' + version)
  return folder
}

test('the app is built with an Ed25519 public key for update signatures', () => {
  const { createPublicKey } = require('node:crypto')
  assert.equal(createPublicKey(readFileSync(join(__dirname, 'update-key.pem'))).asymmetricKeyType, 'ed25519')
  assert.ok(JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8')).build.files.includes('update-key.pem'), 'The key is packaged with the app')
})

test('each signed installer passes, and every change to the installer, its name, or the key fails', () => {
  const key = pair(), folder = release('1.22.0')
  assert.deepEqual(signRelease(folder, '1.22.0', key.privateKey), installers.map(installer => `OpenBorg-1.22.0-${installer}.sig`))
  const file = installer => join(folder, `OpenBorg-1.22.0-${installer}`)
  const signature = installer => readFileSync(file(installer) + '.sig', 'utf8')
  for (const installer of installers) checkInstaller(file(installer), '1.22.0', signature(installer), key.publicKey)

  const refused = /does not carry OpenBorg’s signature\. Nothing was installed\./
  // Another platform's signature, another key, or a signature that is not one.
  assert.throws(() => checkInstaller(file('win-x64.exe'), '1.22.0', signature('linux-amd64.deb'), key.publicKey), refused)
  assert.throws(() => checkInstaller(file('win-x64.exe'), '1.22.0', signature('win-x64.exe'), pair().publicKey), refused)
  for (const garbage of ['', 'not base64 !', Buffer.alloc(64).toString('base64'), signature('win-x64.exe').slice(0, 40)]) {
    assert.throws(() => checkInstaller(file('win-x64.exe'), '1.22.0', garbage, key.publicKey), refused, JSON.stringify(garbage))
  }
  // One changed byte in the installer.
  const bytes = readFileSync(file('linux-amd64.deb'))
  bytes[3] ^= 1
  writeFileSync(file('linux-amd64.deb'), bytes)
  assert.throws(() => checkInstaller(file('linux-amd64.deb'), '1.22.0', signature('linux-amd64.deb'), key.publicKey), refused)
  // A signed older installer offered as a newer version, and a file that is not an installer.
  const old = release('1.21.0')
  signRelease(old, '1.21.0', key.privateKey)
  const older = join(old, 'OpenBorg-1.21.0-win-x64.exe')
  checkInstaller(older, '1.21.0', readFileSync(older + '.sig', 'utf8'), key.publicKey)
  assert.throws(() => checkInstaller(older, '1.22.0', readFileSync(older + '.sig', 'utf8'), key.publicKey), /is not an installer of OpenBorg 1\.22\.0/)
  assert.throws(() => checkInstaller(join(folder, 'OpenBorg-1.22.0-mac-arm64.dmg'), '1.22.0', 'x', key.publicKey), /is not an installer/)
})

test('a release is signed only with an Ed25519 key, and only when every installer is there', () => {
  const folder = release('1.22.0')
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  assert.throws(() => signRelease(folder, '1.22.0', pem(rsa)), /must be an Ed25519 private key/)
  assert.throws(() => signRelease(release('1.22.0').replace(/$/, '-missing'), '1.22.0', pair().privateKey))
})

test('the app fetches the signature published with the release and refuses a release without one', async () => {
  const key = pair(), folder = release('1.22.0')
  signRelease(folder, '1.22.0', key.privateKey)
  const file = join(folder, 'OpenBorg-1.22.0-mac-arm64.zip')
  const asked = []
  const fetch = found => async url => { asked.push(url); return found ? { ok: true, text: async () => readFileSync(file + '.sig', 'utf8') } : { ok: false, status: 404 } }
  await checkDownload({ file, version: '1.22.0', publicKey: key.publicKey, fetch: fetch(true) })
  assert.deepEqual(asked, ['https://github.com/ktamas77/openborg/releases/download/v1.22.0/OpenBorg-1.22.0-mac-arm64.zip.sig'])
  await assert.rejects(checkDownload({ file, version: '1.22.0', publicKey: key.publicKey, fetch: fetch(false) }),
    /OpenBorg 1\.22\.0 was published without a signature for OpenBorg-1\.22\.0-mac-arm64\.zip\. Nothing was installed\./)
  await assert.rejects(checkDownload({ file, version: '1.22.0', publicKey: pair().publicKey, fetch: fetch(true) }), /does not carry OpenBorg’s signature/)
})

test('the signature is fetched from where the app’s updates are published', () => {
  const { releaseFolder } = require('./update-signature.cjs')
  assert.equal(releaseFolder('owner: ktamas77\nrepo: openborg\nprovider: github\n', '1.22.0'), 'https://github.com/ktamas77/openborg/releases/download/v1.22.0')
  assert.equal(releaseFolder('provider: generic\nurl: http://127.0.0.1:4321/\n', '1.22.0'), 'http://127.0.0.1:4321')
  assert.equal(releaseFolder("provider: 'generic'\nurl: 'http://127.0.0.1:4321'\n", '1.22.0'), 'http://127.0.0.1:4321')
  assert.equal(releaseFolder('', '1.22.0'), 'https://github.com/ktamas77/openborg/releases/download/v1.22.0')
})

test('the signing command checks what it signed with the key the app is built with', () => {
  const { execFileSync } = require('node:child_process')
  const key = pair(), folder = release('1.22.0'), keyFile = join(folder, 'public.pem')
  writeFileSync(keyFile, key.publicKey)
  const run = (env, publicKey = keyFile) => execFileSync(process.execPath, [join(__dirname, 'update-signature.cjs'), folder, '1.22.0'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env, OPENBORG_UPDATE_PUBLIC_KEY: publicKey },
  })
  assert.equal(run({ OPENBORG_UPDATE_SIGNING_KEY: key.privateKey }).trim().split('\n').length, installers.length)
  assert.throws(() => run({ OPENBORG_UPDATE_SIGNING_KEY: pair().privateKey }), /does not carry OpenBorg’s signature/, 'Signed with another key')
  assert.throws(() => run({ OPENBORG_UPDATE_SIGNING_KEY: '' }), /Set OPENBORG_UPDATE_SIGNING_KEY/)
})
