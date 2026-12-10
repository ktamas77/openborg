'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { packageConfig } = require('./package.cjs')

test('preview packaging keeps ad-hoc macOS signing', () => {
  assert.deepEqual(packageConfig('darwin', false, {}), { mac: { identity: '-', notarize: false } })
  assert.deepEqual(packageConfig('win32', false, {}), {})
})

test('signed release packaging fails closed when credentials are absent', () => {
  assert.throws(() => packageConfig('darwin', true, { CSC_LINK: 'local' }), /APPLE_API_KEY/)
  assert.throws(() => packageConfig('win32', true, { AZURE_CLIENT_ID: 'fixture' }), /OPENBORG_WIN_CERTIFICATE_PROFILE/)
  assert.deepEqual(packageConfig('darwin', true, {
    CSC_LINK: 'fixture', CSC_KEY_PASSWORD: 'fixture', APPLE_API_KEY: 'fixture', APPLE_API_KEY_ID: 'fixture', APPLE_API_ISSUER: 'fixture',
  }), { forceCodeSigning: true, mac: { notarize: true }, dmg: { sign: true } })
  const passwordSettings = {
    CSC_LINK: 'fixture', CSC_KEY_PASSWORD: 'fixture', APPLE_ID: 'fixture', APPLE_APP_SPECIFIC_PASSWORD: 'fixture',
  }
  assert.throws(() => packageConfig('darwin', true, passwordSettings), /APPLE_TEAM_ID/)
  assert.deepEqual(packageConfig('darwin', true, { ...passwordSettings, APPLE_TEAM_ID: 'fixture' }),
    { forceCodeSigning: true, mac: { notarize: true }, dmg: { sign: true } })
})

test('the packaged app holds every file the app loads', () => {
  const { readFileSync } = require('node:fs')
  const { join } = require('node:path')
  const files = new Set(require('./package.json').build.files)
  const loaded = new Set()
  const pending = ['main.cjs']
  // Follows local requires, and the pages, scripts and files main.cjs opens by name next to it.
  while (pending.length) {
    const file = pending.pop()
    if (loaded.has(file)) continue
    loaded.add(file)
    const source = readFileSync(join(__dirname, file), 'utf8')
    for (const [, name] of source.matchAll(/require\('\.\/([^']+)'\)|join\(__dirname, '([^']+)'\)/g).map(match => [, match[1] ?? match[2]])) {
      if (name.endsWith('.cjs')) pending.push(name)
      else loaded.add(name)
    }
    for (const [, name] of source.matchAll(/(?:src|href)="([\w.-]+)"/g)) loaded.add(name)
  }
  for (const page of [...loaded].filter(name => name.endsWith('.html'))) {
    for (const [, name] of readFileSync(join(__dirname, page), 'utf8').matchAll(/(?:src|href)="([\w.-]+)"/g)) loaded.add(name)
  }
  assert.deepEqual([...loaded].filter(name => !files.has(name)), [])
})
