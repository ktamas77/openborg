import type { ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { db } from './db.ts'
import { runOutputChannel, type RunOutput } from './run-output.ts'

const subscribers = new Map<string, Set<ServerResponse>>()
// A workspace holds one reply stream while it is visible. The limit counts every stream of the session.
const maxSessionStreams = 32

function deliver({ payload }: { payload?: string }) {
  let event: RunOutput
  try { event = JSON.parse(payload ?? '') } catch { return }
  const streams = subscribers.get(event.agent)
  if (!streams || typeof event.run !== 'string' || typeof event.at !== 'number' || typeof event.text !== 'string') return
  const frame = 'data: ' + JSON.stringify({ run: event.run, at: event.at, text: event.text }) + '\n\n'
  for (const stream of streams) {
    // A reader that falls far behind reconnects and resumes from the saved reply.
    if (stream.writableLength > 1024 * 1024) stream.destroy()
    else stream.write(frame)
  }
}

// The saved reply stays available through the runs API while this connection is down.
async function listen() {
  let client: PoolClient | undefined
  try {
    client = await db.connect()
    const lost = new Promise<void>(resolve => {
      client!.once('error', () => resolve())
      client!.once('end', () => resolve())
    })
    client.on('notification', deliver)
    await client.query('LISTEN ' + runOutputChannel)
    await lost
  } catch {
    // Retry below.
  }
  client?.removeListener('notification', deliver)
  client?.release(true)
  setTimeout(listen, 1000).unref()
}

export function runEventRoutes(app: FastifyInstance, session: {
  hash: (cookie?: string) => string | undefined
  expiry: (hash: string | undefined) => Promise<number | undefined>
  sockets: Map<string, Set<Duplex>>
}) {
  void listen()
  app.get<{ Params: { id: string } }>('/api/agents/:id/events', async (request, reply) => {
    const agent = z.uuid().parse(request.params.id)
    const hash = session.hash(request.headers.cookie)
    if (!hash) return reply.code(401).send({ error: 'Sign in required' })
    // Sign-out destroys every socket registered for the session. Register before the first wait,
    // so a sign-out during the checks below closes this request as well.
    const socket = request.raw.socket
    const sockets = session.sockets.get(hash) ?? new Set<Duplex>()
    const open = sockets.size
    session.sockets.set(hash, sockets)
    sockets.add(socket)
    const release = () => {
      sockets.delete(socket)
      if (!sockets.size && session.sockets.get(hash) === sockets) session.sockets.delete(hash)
    }
    const refuse = (status: number, error: string) => {
      release()
      return reply.code(status).send({ error })
    }
    const until = await session.expiry(hash)
    if (!until) return refuse(401, 'Sign in required')
    if (!(await db.query('SELECT 1 FROM agents WHERE id = $1', [agent])).rowCount) return refuse(404, 'Agent not found')
    if (open >= maxSessionStreams) return refuse(429, 'Too many open streams')
    reply.hijack()
    if (socket.destroyed) return release()
    const stream = reply.raw
    // A hijacked reply no longer sends the security headers the request hook prepared.
    for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) stream.setHeader(name, value)
    stream.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' })
    stream.write('retry: 2000\n\n')
    const streams = subscribers.get(agent) ?? new Set<ServerResponse>()
    subscribers.set(agent, streams)
    streams.add(stream)
    const beat = setInterval(() => stream.write(': keep\n\n'), 20000)
    const expire = setTimeout(() => stream.end(), Math.max(0, until - Date.now()))
    stream.once('close', () => {
      clearInterval(beat)
      clearTimeout(expire)
      streams.delete(stream)
      if (!streams.size) subscribers.delete(agent)
      release()
    })
  })
}
