import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ownerClient, waitFor } from './owner-client.mjs'

const origin = process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080'
const directory = await mkdtemp(join(tmpdir(), 'verify-openborg-export-'))
const owner = ownerClient(origin)
const settings = '/api/settings/export'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
async function download(path, name) {
  const response = await owner.response(path)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('content-type'), 'application/gzip')
  assert.match(response.headers.get('content-disposition'), /^attachment; filename="openborg-[^"]+\.tar\.gz"$/)
  const archive = join(directory, name)
  await writeFile(archive, Buffer.from(await response.arrayBuffer()), { mode: 0o600 })
  const get = file => execFileSync('tar', ['-xOzf', archive, file])
  const manifest = get('SHA256SUMS').toString().trim().split('\n')
  for (const entry of manifest) {
    const [digest, file] = entry.split('  ')
    assert.equal(hash(get(file)), digest)
  }
  return { manifest, get }
}
try {
  assert.equal((await fetch(origin + settings)).status, 401)
  await owner.login()
  const agent = await owner.request('/api/agents', { name: 'Export fixture agent', instructions: 'Keep the report.' }, 201)
  const base = '/api/agents/' + agent.id
  await owner.request(base + '/profiles', { name: 'Work profile' }, 201)
  const empty = await download(base + '/export', 'empty-agent.tar.gz')
  assert.equal(empty.manifest.length, 1)
  assert.equal(JSON.parse(empty.get('agent.json')).agent.id, agent.id)

  await owner.request(base + '/computer', { action: 'start' })
  await waitFor(async () => (await owner.request(base + '/computer')).status === 'running', 'export fixture desktop')
  await owner.response(base + '/export', undefined, 409)
  await owner.request(base + '/files', {
    name: 'report.txt', data: Buffer.from('workspace export fixture\n').toString('base64'),
  }, 201)
  const run = await owner.request(base + '/runs', { prompt: 'Report the browser profile ID.' }, 201)
  await waitFor(async () => (await owner.request(base + '/runs')).some(item => item.id === run.id && item.status === 'completed'),
    'conversation included in export')
  await owner.request(base + '/computer', { action: 'stop' })
  const exported = await download(base + '/export', 'agent.tar.gz')
  const state = JSON.parse(exported.get('agent.json'))
  assert.equal(state.agent.id, agent.id)
  assert.equal(state.agent.instructions, 'Keep the report.')
  assert.equal(state.profiles[0].name, 'Work profile')
  assert.equal(state.runs.find(item => item.id === run.id).status, 'completed')
  assert.ok(state.model_calls.some(item => item.run_id === run.id))
  assert.equal(exported.manifest.length, 3)
  const workspace = join(directory, 'workspace.tar.gz')
  await writeFile(workspace, exported.get('openborg-workspace-' + agent.id + '.tar.gz'), { mode: 0o600 })
  assert.equal(execFileSync('tar', ['-xOzf', workspace, './report.txt'], { encoding: 'utf8' }), 'workspace export fixture\n')

  const login = await owner.response('/api/login', { password: process.env.OPENBORG_PASSWORD })
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const cancelled = await fetch(origin + settings, { headers: { cookie } })
  assert.equal(cancelled.status, 200)
  await cancelled.body.cancel()
  await waitFor(async () => {
    const next = await fetch(origin + settings, { headers: { cookie } })
    if (next.status === 409) { await next.body.cancel(); return false }
    assert.equal(next.status, 200)
    await next.arrayBuffer()
    return true
  }, 'another export after cancelling a download')
  const global = await download(settings, 'settings.tar.gz')
  const next = await download(settings, 'settings-next.tar.gz')
  assert.equal(next.manifest.length, 1, 'A completed download releases the export lock')
  assert.equal(global.manifest.length, 1)
  const dump = global.get('database.dump')
  assert.equal(dump.subarray(0, 5).toString(), 'PGDMP')
  assert.ok(!dump.includes(Buffer.from(process.env.OPENBORG_PASSWORD ?? 'fixture-not-present')))
  if (process.env.OPENBORG_TEST_RECOVERY === '1') {
    const contents = execFileSync('docker', ['compose', 'exec', '-T', 'db', 'pg_restore', '-l'], { input: dump, encoding: 'utf8' })
    assert.match(contents, /TABLE DATA public agents/)
    assert.match(contents, /TABLE DATA public vault_credentials/)
  }
  console.log('Verified authenticated agent and global exports, hashes, workspace contents, conversation data, and PostgreSQL dump')
} finally {
  await rm(directory, { recursive: true, force: true })
}
