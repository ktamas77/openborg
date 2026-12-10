import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The desktop app starts a stopped local installation whose Docker networks were deleted, as `docker network prune`
// does to a stopped Compose project, and its data volume stays.
//
//   node tests/desktop-local-start.mjs
const { startLocal } = createRequire(import.meta.url)('../apps/desktop/local.cjs')
const project = 'obstart' + process.pid
const folder = mkdtempSync(join(tmpdir(), 'openborg-start-'))
const docker = (...args) => execFileSync('docker', args, { cwd: folder, encoding: 'utf8', timeout: 120000 }).trim()
const compose = (...args) => docker('compose', '-p', project, ...args)
writeFileSync(join(folder, 'docker-compose.yml'), `services:
  api:
    image: alpine:3
    command: ["sleep", "600"]
    ports: ["127.0.0.1:4197:4080"]
    networks: [inner]
    volumes: ["data:/data"]
  db:
    image: alpine:3
    command: ["sleep", "600"]
networks:
  inner: {}
volumes:
  data: {}
`)
try {
  compose('up', '-d')
  docker('exec', project + '-api-1', 'sh', '-c', 'echo kept > /data/mark')
  compose('stop')
  docker('network', 'rm', project + '_inner', project + '_default')
  assert.throws(() => compose('start'), /network .*not found/)
  assert.equal(await startLocal('4197'), undefined)
  assert.equal(docker('inspect', '--format', '{{.State.Running}}', project + '-api-1'), 'true')
  assert.equal(docker('exec', project + '-api-1', 'cat', '/data/mark'), 'kept')
} finally {
  try { compose('down', '-v') } catch { /* Nothing was made. */ }
  rmSync(folder, { recursive: true, force: true })
}
console.log('Verified that the desktop app starts a local installation whose networks were deleted, with its data')
