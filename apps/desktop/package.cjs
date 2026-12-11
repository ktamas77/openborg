'use strict'

function packageConfig(platform, signed, env) {
  if (!signed) return platform === 'darwin' ? { mac: { identity: '-', notarize: false } } : {}
  const required = platform === 'darwin'
    ? ['CSC_LINK', 'CSC_KEY_PASSWORD', ...(env.APPLE_ID || env.APPLE_APP_SPECIFIC_PASSWORD
      ? ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']
      : ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'])]
    : platform === 'win32'
      ? ['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'OPENBORG_WIN_PUBLISHER',
        'OPENBORG_WIN_ENDPOINT', 'OPENBORG_WIN_SIGNING_ACCOUNT', 'OPENBORG_WIN_CERTIFICATE_PROFILE']
      : []
  if (required.some(name => !env[name])) {
    throw new Error('Missing desktop signing settings: ' + required.filter(name => !env[name]).join(', '))
  }
  if (platform === 'darwin') return { forceCodeSigning: true, mac: { notarize: true }, dmg: { sign: true } }
  if (platform === 'win32') return {
    forceCodeSigning: true,
    win: { azureSignOptions: {
      publisherName: env.OPENBORG_WIN_PUBLISHER,
      endpoint: env.OPENBORG_WIN_ENDPOINT,
      codeSigningAccountName: env.OPENBORG_WIN_SIGNING_ACCOUNT,
      certificateProfileName: env.OPENBORG_WIN_CERTIFICATE_PROFILE,
    } },
  }
  return {}
}
module.exports = { packageConfig }

if (require.main === module) {
  // The app starts the OpenBorg of its own release from these Compose files.
  const { copyFileSync } = require('node:fs')
  const { join } = require('node:path')
  copyFileSync(join(__dirname, '../../docker-compose.yml'), join(__dirname, 'docker-compose.yml'))
  copyFileSync(join(__dirname, '../../infrastructure/deployment/compose.images.yml'), join(__dirname, 'compose.images.yml'))
  Promise.resolve().then(() => require('electron-builder').build({
    config: packageConfig(process.platform, process.argv.includes('--signed'), process.env), publish: 'never',
  })).catch(error => { console.error(error.message); process.exitCode = 1 })
}
