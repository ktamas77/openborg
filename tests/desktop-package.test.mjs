import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import staticFiles from '@fastify/static'
import Fastify from 'fastify'
import { _electron } from 'playwright-core'

test('the installed desktop client opens the OpenBorg workspace', { timeout: 60000 }, async t => {
  const executablePath = process.env.OPENBORG_TEST_DESKTOP_PATH
  assert.ok(executablePath, 'Select the executable from the installed package')
  const app = Fastify()
  const password = 'desktop-package-fixture'
  let electron
  const profile = await mkdtemp(join(tmpdir(), 'openborg-package-'))
  t.after(async () => {
    try { await electron?.close() } finally {
      await app.close()
      await rm(profile, { recursive: true, force: true })
    }
  })

  app.get('/api/agents', (request, reply) => request.headers.cookie === 'fixture_session=local'
    ? reply.send([]) : reply.code(401).send({ error: 'Sign in required' }))
  app.post('/api/login', (request, reply) => request.body?.password === password
    ? reply.header('Set-Cookie', 'fixture_session=local; Path=/; HttpOnly; SameSite=Strict').send({ signedIn: true })
    : reply.code(401).send({ error: 'Invalid password' }))
  await app.register(staticFiles, { root: fileURLToPath(new URL('../apps/web/dist', import.meta.url)) })
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })

  electron = await _electron.launch({ executablePath, args: ['--user-data-dir=' + profile], chromiumSandbox: true })
  const launcher = await electron.firstWindow()
  // The installed app updates itself from the OpenBorg releases.
  const resources = await electron.evaluate(() => process.resourcesPath)
  assert.match(await readFile(join(resources, 'app-update.yml'), 'utf8'), /^provider: github$/m)
  await launcher.getByText(/^Version \d+\.\d+\.\d+$/).waitFor()
  await launcher.getByText('Connect to another server…', { exact: true }).click()
  await launcher.getByLabel('Server address').fill(origin)
  const opening = electron.waitForEvent('window')
  await launcher.getByRole('button', { name: 'Connect', exact: true }).click()
  const page = await opening
  await page.getByLabel('Owner password').fill(password)
  assert.equal(await page.getByRole('button', { name: 'Use a passkey', exact: true }).count(), 0)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('heading', { name: 'Create your first agent' }).waitFor()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  await settings.waitFor()
  assert.equal(await settings.getByRole('button', { name: 'Passkeys', exact: true }).count(), 0)
  await settings.getByRole('button', { name: 'Close', exact: true }).click()
  assert.equal(await page.evaluate(() => typeof window.openborgLauncher), 'undefined')
  await page.close()
  await launcher.getByLabel('Server address').waitFor({ state: 'visible' })
})
