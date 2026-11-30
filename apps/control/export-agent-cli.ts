import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'
import { z } from 'zod'
import { workspaceName } from './workspace-files.ts'

try {
  const agent = z.uuid().parse(process.argv[2])
  const filename = workspaceName.optional().parse(process.argv[3])
  const origin = new URL(process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080').origin
  const local = 'http://127.0.0.1:4080'
  const headers = { origin, 'content-type': 'application/json' }
  const login = await fetch(local + '/api/login', {
    method: 'POST', headers, body: JSON.stringify({ password: process.env.OPENBORG_PASSWORD }),
    signal: AbortSignal.timeout(10000), redirect: 'error',
  })
  const cookie = login.headers.getSetCookie().find(value => value.startsWith('openborg_session='))?.split(';')[0]
  if (!login.ok || !cookie) throw new Error('Could not authenticate to the local OpenBorg API')
  try {
    const path = filename ? '/files/' + encodeURIComponent(filename) : '/export'
    const response = await fetch(local + '/api/agents/' + agent + path, {
      headers: { origin, cookie }, signal: AbortSignal.timeout(15 * 60_000), redirect: 'error',
    })
    if (!response.ok || !response.body) {
      const instruction = filename ? 'Start the computer and check the workspace filename.' : 'Stop the computer and finish or cancel its current run.'
      throw new Error('Agent export failed (HTTP ' + response.status + '). ' + instruction)
    }
    await pipeline(Readable.fromWeb(response.body as unknown as ReadableStream<Uint8Array>), process.stdout)
  } finally {
    await fetch(local + '/api/logout', { method: 'POST', headers: { origin, cookie }, signal: AbortSignal.timeout(10000) }).catch(() => {})
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Agent export failed')
  process.exitCode = 1
}
