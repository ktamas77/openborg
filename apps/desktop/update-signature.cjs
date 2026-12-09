'use strict'

// An update installs only with OpenBorg's own signature over its installer. The release workflow signs each
// installer with a private key that only it holds, and the app checks the signature with the public key it was built
// with. A release or metadata file that someone changed cannot install anything. macOS also checks Apple's signature.

const { createHash, createPrivateKey, createPublicKey, sign, verify } = require('node:crypto')
const { readFileSync, writeFileSync } = require('node:fs')
const { basename, join } = require('node:path')

const releases = 'https://github.com/ktamas77/openborg/releases'
// The installers an app updates from, one platform each. The disk images are for people and are not signed here.
const installers = ['mac-arm64.zip', 'mac-x64.zip', 'win-x64.exe', 'linux-amd64.deb']
// What a signature covers: the installer's name, which carries its version and platform, and its SHA-512.
const signed = (name, bytes) => Buffer.from(`OpenBorg update\n${name}\n${createHash('sha512').update(bytes).digest('base64')}\n`)

// Writes OpenBorg-<version>-<installer>.sig beside each installer of the release in `folder`.
function signRelease(folder, version, privateKey) {
  const key = createPrivateKey(privateKey)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The update signing key must be an Ed25519 private key.')
  return installers.map(installer => {
    const name = `OpenBorg-${version}-${installer}`
    writeFileSync(join(folder, name + '.sig'), sign(null, signed(name, readFileSync(join(folder, name))), key).toString('base64') + '\n')
    return name + '.sig'
  })
}

// Throws unless `file` is the installer of `version` and `signature` is OpenBorg's over it. The name has to match,
// so that a signed installer of an older version cannot be passed off as a newer one.
function checkInstaller(file, version, signature, publicKey) {
  const name = basename(file)
  if (!installers.some(installer => name === `OpenBorg-${version}-${installer}`)) throw new Error(`The download ${name} is not an installer of OpenBorg ${version}. Nothing was installed.`)
  let valid = false
  try {
    valid = verify(null, signed(name, readFileSync(file)), createPublicKey(publicKey), Buffer.from(String(signature).trim(), 'base64'))
  } catch {}
  if (!valid) throw new Error(`The download of OpenBorg ${version} does not carry OpenBorg’s signature. Nothing was installed.`)
}

// Where an update's installer and its signature are published, from the updater settings the app was built with:
// the GitHub release of that version, or the folder of a plain web server.
function releaseFolder(settings, version) {
  const generic = /^provider: ['"]?generic['"]?$/m.test(settings) && settings.match(/^url: ['"]?([^'"\s]+)['"]?$/m)
  return generic ? generic[1].replace(/\/+$/, '') : `${releases}/download/v${version}`
}

// Fetches the signature published with the installer and checks the downloaded installer against it.
async function checkDownload({ file, version, folder = releaseFolder('', version), publicKey, fetch }) {
  const response = await fetch(`${folder}/${basename(file)}.sig`)
  if (!response.ok) throw new Error(`OpenBorg ${version} was published without a signature for ${basename(file)}. Nothing was installed.`)
  checkInstaller(file, version, await response.text(), publicKey)
}

module.exports = { checkDownload, checkInstaller, installers, releaseFolder, releases, signRelease }

// node update-signature.cjs <folder> <version>, with the private key in OPENBORG_UPDATE_SIGNING_KEY. It checks each
// signature with the public key the app is built with, so a release signed with another key is not published.
if (require.main === module) {
  try {
    const [folder, version] = process.argv.slice(2)
    if (!process.env.OPENBORG_UPDATE_SIGNING_KEY) throw new Error('Set OPENBORG_UPDATE_SIGNING_KEY to sign the update installers.')
    const publicKey = readFileSync(process.env.OPENBORG_UPDATE_PUBLIC_KEY ?? join(__dirname, 'update-key.pem'))
    for (const file of signRelease(folder, version, process.env.OPENBORG_UPDATE_SIGNING_KEY)) {
      const installer = join(folder, file.slice(0, -4))
      checkInstaller(installer, version, readFileSync(installer + '.sig', 'utf8'), publicKey)
      console.log(file)
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
