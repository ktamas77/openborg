'use strict'

// Writes the files an installed app reads to find its update: one for each platform, naming the release's installers
// for it with their size and SHA-512. Run it on the installers that will be published, after signing, so that the
// digests are the ones an app checks its download against.

const { createHash } = require('node:crypto')
const { readdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

// The file each platform's updater asks for, and the installers it installs from.
const platforms = [
  { file: 'latest-mac.yml', installers: ['mac-arm64.zip', 'mac-x64.zip'] },
  { file: 'latest.yml', installers: ['win-x64.exe'] },
  { file: 'latest-linux.yml', installers: ['linux-amd64.deb'] },
]

function releaseMetadata(folder, version, released = new Date()) {
  if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) throw new Error('Expected a release version such as 1.2.3.')
  const present = new Set(readdirSync(folder))
  return platforms.map(({ file, installers }) => {
    const lines = [`version: ${JSON.stringify(version)}`, 'files:']
    for (const installer of installers) {
      const name = `OpenBorg-${version}-${installer}`
      // An app that finds no installer for its platform cannot update, so a release without one is not published.
      if (!present.has(name)) throw new Error(`The release has no ${name}.`)
      const bytes = readFileSync(join(folder, name))
      lines.push(`  - url: ${JSON.stringify(name)}`,
        `    sha512: ${JSON.stringify(createHash('sha512').update(bytes).digest('base64'))}`, `    size: ${bytes.length}`)
    }
    lines.push(`releaseDate: ${JSON.stringify(released.toISOString())}`, '')
    writeFileSync(join(folder, file), lines.join('\n'))
    return file
  })
}

module.exports = { releaseMetadata }

if (require.main === module) {
  try {
    for (const file of releaseMetadata(process.argv[2], process.argv[3])) console.log(file)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
