import { randomUUID, timingSafeEqual } from 'node:crypto'
import { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import Fastify, { type FastifyReply } from 'fastify'
import Docker from 'dockerode'
import { databaseArchive, volumeArchive } from './archive.ts'
import { WebSocket, WebSocketServer } from 'ws'
import { fileFolder, maxWorkspaceBytes, maxWorkspaceRequest, sharedAccess, sharedExceeds, workspaceName, workspaceUpload, type SharedAccess } from '../control/workspace-files.ts'
import { clipboardLimit, clipboardRequest, clipboardText } from '../control/clipboard.ts'
import { failureText, logChanged, logCleared, logService, sparing, systemLog } from '../control/system-log.ts'
import { openborgVersion } from '../control/version.ts'
import { computerLimits, memoryRange, stillFull, usageFrom, withMemory, type Sample, type Usage } from '../control/computer-usage.ts'
import { idleLongEnough } from '../control/idle-stop.ts'

// Node runs as the container's first process, which takes no signal it has not asked for, so a stop is answered here.
// When OpenBorg stops, its computers stop with it, so none keeps using the host's processors and memory unseen.
logService('runtime', () => void stopComputers().finally(() => process.exit(0)))
const app = Fastify({ bodyLimit: 128 * 1024 })
const docker = new Docker({ socketPath: '/var/run/docker.sock' })
const ws = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 })
const tokens = { owner: process.env.RUNTIME_OWNER_TOKEN, run: process.env.RUNTIME_RUN_TOKEN }
if (Object.values(tokens).some(value => !value || value.length < 32) || tokens.owner === tokens.run) {
  throw new Error('Configure distinct random runtime tokens')
}
const egress = process.env.EGRESS_CONTAINER ?? 'openborg-egress'
const image = process.env.AGENT_IMAGE ?? 'openborg-agent:local'
const limits = computerLimits(process.env)
const seccomp = JSON.stringify(JSON.parse(readFileSync(new URL('../../infrastructure/agent-image/chromium-seccomp.json', import.meta.url), 'utf8')))
const workspace = '/workspace'
const desk = 'borgdesk'
const shell = 'borgtool'
const display = ['DISPLAY=:1', 'XAUTHORITY=/tmp/openborg-xauth']
const pointerCoordinates = z.object({ x: z.int().min(0).max(1919), y: z.int().min(0).max(1079) })
// shortcut: leases live in this manager, fence them durably before supporting multiple managers.
const leases = new Map<string, { key: string; mode: 'run' | 'owner'; until: number; clients: Set<WebSocket>; busy: boolean }>()
const lifecycle = new Set<string>()
const halted = new Set<string>()
const idSchema = z.uuid()
const profileSchema = z.union([z.literal('default'), z.uuid()])
// The megabytes the owner chose for this agent's computer. Without them it gets what every computer gets.
const memorySchema = z.int().min(memoryRange.least).max(memoryRange.most).nullish()
const startSchema = z.object({
  action: z.enum(['start', 'stop', 'restart']),
  resolution: z.enum(['1280x800', '1600x900', '1920x1080']),
  profile: profileSchema.default('default'),
  shared: sharedAccess.default('off'),
  memory: memorySchema,
})
const tools = z.discriminatedUnion('name', [
  z.object({
    name: z.literal('web'), url: z.httpUrl().max(2000).optional(),
    action: z.enum(['click', 'fill', 'press']).optional(),
    selector: z.string().min(1).max(500).optional(), value: z.string().max(2000).optional(),
  }).refine(tool => !tool.action || (!tool.url && !!tool.selector && (tool.action === 'click' || tool.value !== undefined))),
  z.object({ name: z.literal('screenshot') }),
  pointerCoordinates.extend({ name: z.literal('click') }),
  // oxlint-disable-next-line no-control-regex -- Control keys use the separate key tool.
  z.object({ name: z.literal('type'), text: z.string().min(1).max(1500).regex(/^[^\u0000-\u001f\u007f]*$/u) }),
  z.object({ name: z.literal('key'), key: z.enum(['Return', 'Escape', 'Tab', 'BackSpace', 'Up', 'Down', 'Left', 'Right', 'ctrl+l', 'ctrl+s', 'ctrl+t', 'ctrl+w', 'alt+F4']) }),
  z.object({ name: z.literal('shell'), command: z.string().min(1).max(6000).refine(s => !s.includes('\0')) }),
])

const runLease = 6 * 60_000
function authorized(mode: 'owner' | 'run', value?: string) {
  const actual = Buffer.from(value ?? '')
  const expected = Buffer.from('Bearer ' + tokens[mode])
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

const pointerWatchers = new Map<string, Set<WebSocket>>()
function broadcastPointer(id: string, coordinates: z.infer<typeof pointerCoordinates> | null) {
  const payload = JSON.stringify(coordinates)
  for (const client of pointerWatchers.get(id) ?? []) {
    if (client.readyState !== WebSocket.OPEN || client.bufferedAmount > 8192) client.terminate()
    else client.send(payload)
  }
}

function state(id: string) {
  const lease = leases.get(id)
  if (lease && lease.until <= Date.now() && !lease.busy) {
    for (const socket of lease.clients) socket.close(1008, 'Lease expired')
    leases.delete(id)
    if (lease.mode === 'run') broadcastPointer(id, null)
    else void clearClipboard(id)
    return
  }
  return lease
}

// When each computer was last used: by a task, the owner, a viewer, its files or its clipboard. The control plane asks
// for the computers nobody has used for the owner's time to stop. Only this manager knows, and it forgets when it
// restarts, so a computer counts as used when it is first seen.
const lastUsed = new Map<string, number>()
const used = (id: string) => { if (idSchema.safeParse(id).success) lastUsed.set(id, Date.now()) }
// The routes that use a computer. Reading its status or what it uses does not.
const usingRoutes = new Set(['/agents/:id/prepare', '/agents/:id/lease', '/agents/:id/lease/:key', '/agents/:id/lease/:key/renew',
  '/agents/:id/tools/:key', '/agents/:id/clipboard/:key?', '/agents/:id/files', '/agents/:id/files/:name', '/agents/:id/import/:key'])
const usesComputer = (method: string, route?: string) => !!route && (usingRoutes.has(route) || (route === '/agents/:id' && method === 'POST'))

const sweep = setInterval(() => {
  for (const id of leases.keys()) state(id)
}, 1000)
sweep.unref()

const computer = (id: string) => docker.getContainer('openborg-agent-' + id)
const agentNetwork = (id: string) => 'openborg-agent-net-' + id
const missing = (error: unknown) => (error as { statusCode?: number }).statusCode === 404
const exec = async (id: string, argv: string[], user = desk, tty = false, stdin = false) =>
  computer(id).exec({
    Cmd: argv, AttachStdin: stdin, AttachStdout: true, AttachStderr: true, Tty: tty,
    WorkingDir: workspace, User: user,
    Env: user === desk ? [...display, 'HOME=/home/borgdesk'] : ['HOME=/home/borgtool'],
  })

async function capture(id: string, argv: string[], user = desk, max = 32 * 1024, stdin?: Buffer) {
  const process = await exec(id, argv, user, false, stdin !== undefined)
  const stream = await process.start({ Tty: false, hijack: true, stdin: stdin !== undefined })
  const output: Buffer[] = []
  const errors: Buffer[] = []
  let size = 0
  let errorSize = 0
  const stdout = new Writable({ write(part: Buffer, _encoding, done) {
    const retained = Math.max(0, max - size)
    if (retained) output.push(part.subarray(0, retained))
    size += part.length
    done()
  } })
  const stderr = new Writable({ write(part: Buffer, _encoding, done) {
    const retained = Math.max(0, 4096 - errorSize)
    if (retained) errors.push(part.subarray(0, retained))
    errorSize += part.length
    done()
  } })
  docker.modem.demuxStream(stream, stdout, stderr)
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => stream.destroy(new Error('Guest execution timed out')), 26000)
    const done = () => { clearTimeout(deadline); resolve() }
    stream.once('end', done)
    stream.once('close', done)
    stream.once('error', error => { clearTimeout(deadline); reject(error) })
    if (stdin !== undefined) stream.end(stdin)
  })
  const status = await process.inspect()
  return {
    output: Buffer.concat(output), errors: Buffer.concat(errors).toString(),
    exitCode: status.ExitCode, truncated: size > max,
  }
}

// xsel keeps serving the text after this command returns, until something else on the desktop copies.
const xsel = (...args: string[]) => ['timeout', '5', 'xsel', '--clipboard', ...args]
// Desktops that may still hold what the owner left on the clipboard. Only a clear that worked removes one.
const uncleared = new Map<string, Promise<boolean>>()
// Text the owner pasted, copied or highlighted during a private takeover must not stay behind for the agent or an MCP client.
// Highlighted text sits in the primary selection, which a middle click pastes.
function clearClipboard(id: string) {
  const cleared: Promise<boolean> = capture(id, ['timeout', '5', 'sh', '-c', 'xsel --primary --clear && xsel --clipboard --clear'])
    // The earlier desktop image has no xsel and exits with 127. OpenBorg can neither fill nor read that desktop's clipboard,
    // so it behaves as it did before the upgrade until its restart.
    .then(result => result.exitCode === 0 || result.exitCode === 127, () => false)
    .then(done => {
      if (done && uncleared.get(id) === cleared) uncleared.delete(id)
      return done
    })
  uncleared.set(id, cleared)
  return cleared
}
// Waits for a clear that is under way and repeats one that failed.
const clipboardCleared = async (id: string) => !uncleared.has(id) || await uncleared.get(id) || clearClipboard(id)
// A restart gives the computer a new desktop. One that kept running through an upgrade also gets the image that has xsel.
const needsRestart = (reply: FastifyReply) => reply.code(409).send({ error: 'Restart the computer to use its clipboard' })

// A computer that gives up says why on a line of its output that starts this way. It is the computer's own
// account, so it is kept as untrusted text: one line, cleaned and cut short like every other message.
async function lastWords(id: string) {
  const marker = 'openborg-reason: '
  try {
    const output = String(await computer(id).logs({ stdout: true, stderr: true, tail: 80 }))
    return output.split('\n').findLast(line => line.includes(marker))?.split(marker)[1]
  } catch {
    return undefined
  }
}

// The number of restarts each computer was last seen with. Docker starts a computer again a moment after it exits,
// so the count is often the only sign left of an exit.
const restartsSeen = new Map<string, number>()
// The last restart of each computer that nobody asked for, until the owner stops or starts it. The reason is the
// computer's own account of itself, so it is passed on as one short line of plain text.
const restarted = new Map<string, { at: string; message?: string }>()
const ownWords = (text?: string) => text?.replace(/\s+/g, ' ').trim().slice(0, 300) || undefined

// The last reading of each container, which tells how much processor time it has used since. A reading less than a
// second old is given again, so several pages asking about one computer do not have Docker read it each time.
const readings = new Map<string, { sample: Sample; usage: Usage }>()
async function containerUsage(name: string) {
  const last = readings.get(name)
  if (last && Date.now() - last.sample.at < 1000) return last.usage
  try {
    const next = usageFrom(await docker.getContainer(name).stats({ stream: false, 'one-shot': true }), last?.sample, Date.now())
    readings.set(name, next)
    return next.usage
  } catch {
    readings.delete(name)
    return undefined
  }
}
// A computer that is almost out of memory is written down when it gets there, and again only after it had room.
// It is read when its page is open and after each thing a task does on it, which is when its memory changes.
const full = new Set<string>()
async function computerUsage(id: string) {
  const usage = await containerUsage('openborg-agent-' + id)
  if (!usage) return usage
  if (!stillFull(full.has(id), usage)) full.delete(id)
  else if (!full.has(id)) {
    full.add(id)
    systemLog('warn', 'computer.memory', { agent: id, megabytes: Math.round(usage.memory / 2 ** 20), limit: Math.round(usage.memoryLimit / 2 ** 20) })
  }
  return usage
}

async function checkComputer(id: string) {
  try {
    const details = await computer(id).inspect()
    const trouble = 'computer:' + id
    // Docker starts a computer again when it exits, so one that keeps exiting stays at starting. Say why, once for each exit.
    if (details.State.Restarting) {
      restartsSeen.set(id, details.RestartCount)
      if (logChanged(trouble, 'exit ' + details.RestartCount)) {
        const message = details.State.Error || await lastWords(id)
        systemLog('warn', 'computer.restarting', {
          agent: id, exitCode: details.State.ExitCode, restarts: details.RestartCount,
          outOfMemory: details.State.OOMKilled || undefined, message,
        })
        restarted.set(id, { at: details.State.FinishedAt, message: ownWords(message) })
      }
      return 'starting'
    }
    if (!details.State.Running) {
      logCleared(trouble)
      restartsSeen.delete(id)
      restarted.delete(id)
      readings.delete('openborg-agent-' + id)
      full.delete(id)
      return 'stopped'
    }
    // One exit is over before anyone looks: the browser closes, as when memory runs out, and seconds later the
    // computer is up again with an empty desktop. Docker no longer has the exit code by then.
    const seen = restartsSeen.get(id)
    restartsSeen.set(id, details.RestartCount)
    if (seen !== undefined && details.RestartCount > seen) {
      const message = await lastWords(id)
      systemLog('warn', 'computer.restarting', { agent: id, restarts: details.RestartCount, since: details.State.StartedAt, message })
      restarted.set(id, { at: details.State.StartedAt, message: ownWords(message) })
    }
    if ((await capture(id, ['test', '-f', '/tmp/openborg-xdg/ready'])).exitCode === 0) {
      if (logCleared(trouble)) systemLog('info', 'computer.ready', { agent: id })
      return 'running'
    }
    // A desktop is ready within seconds. One that runs this long without its browser is stuck.
    const seconds = Math.round((Date.now() - Date.parse(details.State.StartedAt)) / 1000)
    if (seconds > 45 && logChanged(trouble, 'waiting ' + details.State.StartedAt)) {
      systemLog('warn', 'computer.not-ready', { agent: id, seconds, restarts: details.RestartCount })
    }
    return 'starting'
  } catch (error) {
    if (missing(error)) return 'stopped'
    throw error
  }
}

async function stop(id: string) {
  await computer(id).stop({ t: 10 }).catch(error => {
    if (!missing(error) && (error as { statusCode?: number }).statusCode !== 304) throw error
  })
}

async function ensureNetwork(id: string) {
  const network = docker.getNetwork(agentNetwork(id))
  try {
    await network.inspect()
  } catch (error) {
    if (!missing(error)) throw error
    const start = Number.parseInt(id.slice(0, 4), 16)
    for (let attempt = 0; ; attempt++) {
      const slot = ((start + attempt) % 8192) * 16
      const subnet = '198.' + (18 + (slot >>> 16)) + '.' + ((slot >>> 8) & 255) + '.' + (slot & 255) + '/28'
      try {
        // Keep small agent networks out of Docker's default pool and Tailscale's address range.
        await docker.createNetwork({
          Name: agentNetwork(id), Driver: 'bridge', Internal: true, EnableIPv6: false,
          IPAM: { Config: [{ Subnet: subnet }] },
          Options: { 'com.docker.network.bridge.gateway_mode_ipv4': 'isolated' },
          Labels: { 'org.openborg.agent': id },
        })
        break
      } catch (failure) {
        const reason = failure instanceof Error ? failure.message : ''
        if (attempt >= 31 || !/overlap|pool has been allocated/i.test(reason)) throw failure
      }
    }
  }
  const proxy = await docker.getContainer(egress).inspect()
  if (!proxy.NetworkSettings.Networks[agentNetwork(id)]) {
    await network.connect({ Container: proxy.Id, EndpointConfig: { Aliases: ['egress'] } })
  }
}

function computerProfile(env: string[] | undefined) {
  return env?.find(value => value.startsWith('OPENBORG_PROFILE='))?.split('=', 2)[1] ?? 'default'
}

// The owner can give an agent's computer the installation's shared folder, to read or to change. It is one Docker
// volume, named as Compose names the volume `shared` of this installation, so that two installations on a host
// share nothing.
const sharedVolume = (process.env.OPENBORG_COMPOSE_PROJECT ?? 'openborg') + '_shared'
const sharedFolder = '/shared'
function computerShared(mounts: { Destination: string; RW: boolean }[] | undefined): SharedAccess {
  const mount = mounts?.find(item => item.Destination === sharedFolder)
  return !mount ? 'off' : mount.RW ? 'write' : 'read'
}

// Docker changes these limits on a computer as it is, so a new setting needs no new computer. Less memory waits
// until the computer is stopped: taken from a running one, it can end the browser and the pages open in it.
// Answers whether the computer still waits for its setting.
async function applyLimits(id: string, current: { State: { Running: boolean }; HostConfig: { Memory?: number; NanoCpus?: number } }, wanted: typeof limits) {
  if (current.HostConfig.Memory === wanted.Memory && current.HostConfig.NanoCpus === wanted.NanoCpus) return false
  if (current.State.Running && wanted.Memory < (current.HostConfig.Memory ?? 0)) return true
  await computer(id).update(wanted)
  // A reading from the moment before is shown with the new limit, so the workspace does not say almost full once more.
  const last = readings.get('openborg-agent-' + id)
  if (last) last.usage.memoryLimit = wanted.Memory
  return false
}

// Stops every running computer of this installation. Their homes, workspaces and browser profiles stay, and each one
// starts again when a task or the owner needs it.
async function stopComputers() {
  const running = (await docker.listContainers({ filters: { label: ['org.openborg.agent'] } }))
    .filter(item => (item.Labels['org.openborg.installation'] ?? item.Labels['com.docker.compose.project']) === project)
  systemLog('info', 'computers.stopped-with-openborg', { computers: running.length })
  await Promise.allSettled(running.map(item => docker.getContainer(item.Id).stop({ t: 10 })))
}

const project = process.env.OPENBORG_COMPOSE_PROJECT ?? 'openborg'

// A computer restarts by itself when its desktop fails, such as when its browser runs out of memory. It does not
// come back when Docker or the host restarts, so only OpenBorg starts it.
const restartPolicy = { Name: 'on-failure' }

async function start(id: string, resolution: string, profile: string, shared: SharedAccess, memory?: number | null) {
  await ensureNetwork(id)
  let current
  try {
    current = await computer(id).inspect()
  } catch (error) {
    if (!missing(error)) throw error
  }
  const wanted = withMemory(limits, memory)
  if (current) await applyLimits(id, current, wanted)
  // A computer made before 1.24.0 came back whenever Docker restarted.
  if (current && current.HostConfig.RestartPolicy?.Name !== restartPolicy.Name) await computer(id).update({ RestartPolicy: restartPolicy })
  const desired = await docker.getImage(image).inspect()
  // A running computer keeps its image through an upgrade, so open pages survive. One that never became ready
  // has nothing to keep and is replaced, so that a fix in the newer image reaches a computer that is stuck.
  if (current?.State.Running && (current.Image === desired.Id || await checkComputer(id) === 'running')) return
  if (current && (current.Image !== desired.Id || computerProfile(current.Config.Env) !== profile || computerShared(current.Mounts) !== shared)) {
    await computer(id).remove({ force: true })
    current = undefined
  }
  if (!current) {
    // Labeled, so that what belongs to an agent can be found after its computer is gone. Docker keeps an existing
    // volume as it is.
    for (const kind of ['home', 'workspace']) await docker.createVolume({ Name: 'openborg-' + kind + '-' + id, Labels: { 'org.openborg.agent': id } })
    await docker.createContainer({
      name: 'openborg-agent-' + id, Image: desired.Id, User: desk,
      // The installation, so that another one on the same Docker leaves this computer alone.
      Labels: { 'org.openborg.agent': id, 'org.openborg.installation': project },
      Env: ['OPENBORG_RESOLUTION=' + resolution, 'OPENBORG_PROFILE=' + profile, 'HTTP_PROXY=http://egress:3128', 'HTTPS_PROXY=http://egress:3128',
        'http_proxy=http://egress:3128', 'https_proxy=http://egress:3128'],
      HostConfig: {
        NetworkMode: agentNetwork(id), Init: false, ReadonlyRootfs: true,
        CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges', 'seccomp=' + seccomp],
        ...wanted, PidsLimit: 512, ShmSize: 256 * 1024 * 1024,
        Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=256m', '/run': 'rw,nosuid,nodev,size=16m' },
        Mounts: [
          { Type: 'volume', Source: 'openborg-home-' + id, Target: '/home/borgdesk' },
          { Type: 'volume', Source: 'openborg-workspace-' + id, Target: workspace },
          ...(shared === 'off' ? [] : [{ Type: 'volume' as const, Source: sharedVolume, Target: sharedFolder, ReadOnly: shared === 'read' }]),
        ],
        RestartPolicy: restartPolicy,
        LogConfig: { Type: 'local', Config: { 'max-size': '2m', 'max-file': '2' } },
      },
    })
  }
  await computer(id).start()
}

app.addHook('onRequest', async (request, reply) => {
  if (request.url === '/health') return
  const route = request.routeOptions.url
  const permission = route === '/agents/:id/tools/:key' || route === '/agents/:id/import/:key' || route === '/agents/:id/prepare' || route === '/agents/:id/recover' || route === '/idle' ? 'run'
    : route === '/agents/:id/lease/:key/renew' ? 'run'
    : route === '/agents/:id/lease' || route === '/agents/:id/lease/:key' ? undefined : 'owner'
  const header = request.headers.authorization
  if (permission ? !authorized(permission, header) : !authorized('owner', header) && !authorized('run', header)) {
    return reply.code(401).send({ error: 'Unauthorized' })
  }
  if (usesComputer(request.method, route)) used((request.params as { id: string }).id)
})
// A request that took a while used the computer until it ended.
app.addHook('onResponse', async request => {
  if (usesComputer(request.method, request.routeOptions.url)) used((request.params as { id: string }).id)
})
class FolderRefused extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
app.setErrorHandler((error, request, reply) => {
  if (error instanceof z.ZodError) return reply.code(400).send({ error: 'Invalid runtime request' })
  if (error instanceof FolderRefused) return reply.code(error.status).send({ error: error.message })
  // What Docker said is the reason a computer did not start or stop. The owner's page only learns that it failed.
  systemLog('error', 'request.failed', {
    method: request.method, route: request.routeOptions.url, agent: (request.params as { id?: string }).id, message: failureText(error),
  })
  return reply.code(503).send({ error: 'Runtime operation failed' })
})
app.get('/health', async () => {
  await docker.ping()
  return { ready: true }
})
app.get<{ Params: { id: string } }>('/agents/:id', async request => {
  const id = idSchema.parse(request.params.id)
  const status = await checkComputer(id)
  return {
    status, ownerControl: state(id)?.mode === 'owner', restarted: restarted.get(id),
    usage: status === 'stopped' ? undefined : await computerUsage(id),
  }
})
// What the given agents' computers and this installation's services use, and what Docker has to give. The control
// plane names the agents, because computers of another installation on the same host carry the same label.
app.post('/usage', async request => {
  const { agents } = z.object({ agents: z.array(idSchema).max(1000) }).parse(request.body)
  const [info, computers, services] = await Promise.all([
    docker.info(),
    docker.listContainers({ filters: { label: ['org.openborg.agent'] } }),
    docker.listContainers({ filters: { label: ['com.docker.compose.project=' + project] } }),
  ])
  const running = new Set(computers.map(item => item.Labels['org.openborg.agent']))
  return {
    host: { cpus: info.NCPU, memory: info.MemTotal },
    agents: await Promise.all(agents.filter(id => running.has(id)).map(async id => ({ id, ...await computerUsage(id), restarted: restarted.get(id) }))),
    // A computer made from an image that Compose built carries the project's label too, and is not a service.
    services: (await Promise.all(services.filter(item => !item.Labels['org.openborg.agent']).map(async item => ({
      name: item.Labels['com.docker.compose.service'] ?? item.Names[0].slice(1), ...await containerUsage(item.Names[0].slice(1)),
    })))).sort((a, b) => a.name.localeCompare(b.name)),
  }
})
// What every computer gets unless the owner chose an amount for its agent, and what Docker has for all of them.
app.get('/memory', async () => ({ standard: limits.Memory / 2 ** 20, host: Math.floor((await docker.info()).MemTotal / 2 ** 20) }))
// The owner chose how much memory this agent's computer gets, or went back to what every computer gets. A computer
// that exists gets it now, so one that is almost full has room without starting again. One that is being started
// or stopped at this moment gets it the next time it starts, as does a running one that is to get less.
app.post<{ Params: { id: string } }>('/agents/:id/memory', async request => {
  const id = idSchema.parse(request.params.id)
  const { memory } = z.object({ memory: memorySchema }).parse(request.body)
  if (lifecycle.has(id)) return { waits: true }
  let current
  try {
    current = await computer(id).inspect()
  } catch (error) {
    if (!missing(error)) throw error
  }
  return { waits: current ? await applyLimits(id, current, withMemory(limits, memory)) : false }
})
// The owner has read why the computer started again.
app.delete<{ Params: { id: string } }>('/agents/:id/restarted', async request => {
  restarted.delete(idSchema.parse(request.params.id))
  return {}
})
app.delete<{ Params: { id: string } }>('/agents/:id', async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  if (state(id) || lifecycle.has(id)) return reply.code(409).send({ error: 'The computer is in use' })
  lifecycle.add(id)
  const ignoreMissing = (error: unknown) => { if (!missing(error)) throw error }
  try {
    await computer(id).remove({ force: true }).catch(ignoreMissing)
    const network = docker.getNetwork(agentNetwork(id))
    const details = await network.inspect().catch(error => { ignoreMissing(error); return undefined })
    for (const [container, endpoint] of Object.entries(details?.Containers ?? {})) {
      if (endpoint.Name === egress) await network.disconnect({ Container: container })
    }
    await network.remove().catch(ignoreMissing)
    for (const kind of ['home', 'workspace']) {
      await docker.getVolume('openborg-' + kind + '-' + id).remove().catch(ignoreMissing)
    }
    halted.delete(id)
    uncleared.delete(id)
    restarted.delete(id)
    readings.delete('openborg-agent-' + id)
    full.delete(id)
    return reply.code(204).send()
  } finally { lifecycle.delete(id) }
})
app.get('/archives/database', async (_request, reply) => {
  const payload = await databaseArchive(docker, process.env.OPENBORG_COMPOSE_PROJECT ?? 'openborg')
  reply.raw.once('close', () => payload.destroy())
  return reply.type('application/octet-stream').send(payload)
})
app.get<{ Params: { id: string; kind: string } }>('/agents/:id/archives/:kind', async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  const kind = z.enum(['home','workspace']).parse(request.params.kind)
  if (state(id) || lifecycle.has(id) || await checkComputer(id) !== 'stopped') {
    return reply.code(409).send({ error: 'Stop the computer before exporting its state' })
  }
  const volume = 'openborg-' + kind + '-' + id
  try { await docker.getVolume(volume).inspect() }
  catch (failure) {
    if (missing(failure)) return reply.code(204).send()
    throw failure
  }
  const payload = await volumeArchive(docker, image, volume)
  reply.raw.once('close', () => payload.destroy())
  return reply.type('application/gzip').send(payload)
})
const fileCommand = '/opt/openborg/workspace-files.mjs'
// The folder a file request names, as the computer knows it. The shared folder is there only in a computer that was
// created with it, and can be written only where it was given to change. What the computer has decides, not what
// the request says the agent may do.
async function folderPath(id: string, query: unknown, writing = false) {
  const { folder } = z.object({ folder: fileFolder }).parse(query)
  if (folder === 'workspace') return workspace
  const access = computerShared((await computer(id).inspect()).Mounts)
  // The agent may have the folder, or the API would not have asked. Its computer was started without it.
  if (access === 'off') throw new FolderRefused(409, 'Restart the computer to give it the shared folder')
  if (writing && access !== 'write') throw new FolderRefused(403, 'This agent can read the shared folder but not change it')
  return sharedFolder
}
app.get<{ Params: { id: string } }>('/agents/:id/files', async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  if (await checkComputer(id) !== 'running') return reply.code(409).send({ error: 'Start the computer to open its files' })
  const result = await capture(id, ['timeout', '12', 'node', fileCommand, 'list', '', await folderPath(id, request.query)])
  if (result.exitCode !== 0 || result.truncated) throw new Error('Workspace listing failed')
  return { files: z.array(workspaceName).max(100).parse(JSON.parse(result.output.toString())) }
})
app.get<{ Params: { id: string; name: string } }>('/agents/:id/files/:name', async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  const name = workspaceName.parse(request.params.name)
  if (await checkComputer(id) !== 'running') return reply.code(409).send({ error: 'Start the computer to open its files' })
  const result = await capture(id, ['timeout', '12', 'node', fileCommand, 'read', name, await folderPath(id, request.query)], desk, maxWorkspaceBytes)
  if (result.exitCode === 3 || result.truncated) return reply.code(413).send({ error: 'This file is larger than 4 MiB' })
  if (result.exitCode !== 0) return reply.code(404).send({ error: 'Workspace file unavailable' })
  return { data: result.output.toString('base64') }
})
async function writeWorkspaceFile(id: string, data: unknown, reply: FastifyReply, folder = workspace) {
  const upload = workspaceUpload.parse(data)
  const bytes = Buffer.from(upload.data, 'base64')
  if (bytes.byteLength > maxWorkspaceBytes) return reply.code(413).send({ error: 'This file is larger than 4 MiB' })
  const result = await capture(id, ['timeout', '12', 'node', fileCommand, 'write', upload.name, folder], desk, 1024, bytes)
  if (result.exitCode === 4) return reply.code(409).send({ error: 'A file with that name already exists' })
  if (result.exitCode !== 0) throw new Error('Workspace upload failed')
  return reply.code(201).send({ name: upload.name })
}
app.post<{ Params: { id: string } }>('/agents/:id/files', { bodyLimit: maxWorkspaceRequest }, async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  if (await checkComputer(id) !== 'running') return reply.code(409).send({ error: 'Start the computer before uploading' })
  return writeWorkspaceFile(id, request.body, reply, await folderPath(id, request.body, true))
})
app.post<{ Params: { id: string; key: string } }>('/agents/:id/import/:key', { bodyLimit: maxWorkspaceRequest }, async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  const lease = state(id)
  if (lease?.mode !== 'run' || lease.key !== request.params.key || lease.busy) {
    return reply.code(409).send({ error: 'An active run lease is required' })
  }
  lease.busy = true
  try { return await writeWorkspaceFile(id, request.body, reply) }
  finally { lease.busy = false }
})
app.post<{ Params: { id: string } }>('/agents/:id', async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  const { action, resolution, profile, shared, memory } = startSchema.parse(request.body)
  if (halted.has(id) || lifecycle.has(id) || state(id)) return reply.code(409).send({ error: 'Release control or cancel the active run first' })
  lifecycle.add(id)
  restarted.delete(id)
  try {
    if (action !== 'start') await stop(id)
    if (action !== 'stop') await start(id, resolution, profile, shared, memory)
    const status = await checkComputer(id)
    systemLog('info', 'computer.' + action, { agent: id, status })
    return { status, ownerControl: false }
  } finally {
    lifecycle.delete(id)
  }
})
// Stops the given agents' computers that nobody has used for the given time. The dispatcher asks once a minute for the
// agents without a task, with the owner's setting. A computer that a task, the owner or a viewer has, or that is
// starting or stopping, counts as used now. Answers the agents whose computers stopped.
app.post('/idle', async request => {
  const { agents, seconds } = z.object({ agents: z.array(idSchema).max(1000), seconds: z.int().min(1).max(86400) }).parse(request.body)
  const running = new Set((await docker.listContainers({ filters: { label: ['org.openborg.agent'] } }))
    .filter(item => (item.Labels['org.openborg.installation'] ?? item.Labels['com.docker.compose.project']) === project)
    .map(item => item.Labels['org.openborg.agent']))
  // Nothing waits between these checks and taking the computers, so no task or owner can get one in between.
  const due = agents.filter(id => {
    if (!running.has(id) || halted.has(id) || lifecycle.has(id)) return false
    if (state(id) || watchers.get(id)?.size || pointerWatchers.get(id)?.size || !lastUsed.has(id)) {
      used(id)
      return false
    }
    return idleLongEnough(lastUsed.get(id)!, Date.now(), seconds)
  })
  for (const id of due) lifecycle.add(id)
  // Each stop can wait ten seconds for the browser to close, so they run together.
  const results = await Promise.all(due.map(async id => {
    try {
      await stop(id)
      lastUsed.delete(id)
      return id
    } catch (failure) {
      systemLog('warn', 'computer.idle-stop-failed', { agent: id, message: failureText(failure) })
    } finally {
      lifecycle.delete(id)
    }
  }))
  return { stopped: results.filter(id => id !== undefined) }
})
app.post<{ Params: { id: string } }>('/agents/:id/halt', async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  halted.add(id)
  for (const client of leases.get(id)?.clients ?? []) client.terminate()
  for (const client of watchers.get(id) ?? []) client.terminate()
  broadcastPointer(id, null)
  leases.delete(id)
  const deadline = Date.now() + 15000
  while (lifecycle.has(id) && Date.now() < deadline) await delay(100)
  if (lifecycle.has(id)) return reply.code(503).send({ error: 'Waiting for an earlier computer operation to stop' })
  await stop(id)
  return reply.code(204).send()
})
app.post<{ Params: { id: string } }>('/agents/:id/recover', async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  if (halted.has(id) || state(id)?.mode === 'owner') return reply.code(204).send()
  if (lifecycle.has(id)) return reply.code(409).send({ error: 'Waiting for computer startup to finish' })
  lifecycle.add(id)
  try {
    leases.delete(id)
    broadcastPointer(id, null)
    for (const client of watchers.get(id) ?? []) client.terminate()
    await stop(id)
    return reply.code(204).send()
  } finally {
    lifecycle.delete(id)
  }
})
app.post<{ Params: { id: string } }>('/agents/:id/resume', async (request, reply) => {
  halted.delete(idSchema.parse(request.params.id))
  return reply.code(204).send()
})
app.post<{ Params: { id: string } }>('/agents/:id/prepare', async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  const { resolution, profile, shared, memory } = startSchema.omit({ action: true }).parse(request.body)
  if (halted.has(id) || lifecycle.has(id)) return reply.code(409).send({ error: 'Wait for the computer operation to finish' })
  const current = state(id)
  if (current) return reply.code(409).send({ error: current.mode === 'run'
    ? 'The agent is still finishing a task. Try taking over again in a moment.'
    : 'Another session has keyboard and mouse control.' })
  lifecycle.add(id)
  try {
    await start(id, resolution, profile, shared, memory)
    const running = await computer(id).inspect()
    if (computerProfile(running.Config.Env) !== profile) {
      return reply.code(409).send({ error: 'The computer is using another browser profile' })
    }
    // A task must not run with a shared folder that the owner has since taken away or made read-only. Docker cannot
    // take a folder out of a running computer, and nobody is there to restart it for a routine or a message from
    // elsewhere, so the computer starts again without the folder. One that has less than its setting keeps running
    // and gets the rest when it next starts, so that its open pages survive: that is a computer that ran while the
    // folder was turned on, or through the upgrade that brought the folder.
    if (sharedExceeds(computerShared(running.Mounts), shared)) {
      await stop(id)
      await start(id, resolution, profile, shared, memory)
      systemLog('info', 'computer.shared-folder-removed', { agent: id })
    }
    const deadline = Date.now() + 22000
    while (!halted.has(id) && Date.now() < deadline) {
      if (await checkComputer(id) === 'running') return { status: 'running' }
      await delay(350)
    }
    return reply.code(503).send({ error: 'The desktop is still starting' })
  } finally {
    lifecycle.delete(id)
  }
})
app.post<{ Params: { id: string } }>('/agents/:id/lease', async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  const { mode, profile, shared } = z.object({ mode: z.enum(['run', 'owner']), profile: profileSchema.optional(), shared: sharedAccess.optional() }).parse(request.body)
  if (!authorized(mode, request.headers.authorization)) return reply.code(403).send({ error: 'Invalid lease role' })
  if (halted.has(id) || lifecycle.has(id) || state(id)) return reply.code(409).send({ error: 'The computer is already in use' })
  const lease = { mode, key: randomUUID(), until: Date.now() + (mode === 'owner' ? 10 * 60_000 : runLease), clients: new Set<WebSocket>(), busy: false }
  leases.set(id, lease)
  let acquired = false
  try {
    if (await checkComputer(id) !== 'running') {
      return reply.code(409).send({ error: 'Start the computer and wait for its desktop' })
    }
    const guest = mode === 'run' ? await computer(id).inspect() : undefined
    if (guest && profile && computerProfile(guest.Config.Env) !== profile) {
      return reply.code(409).send({ error: 'Start the browser profile selected for this run' })
    }
    // No task gets a shared folder that the owner has since taken away or made read-only. The owner is there for a
    // task sent from the workspace, and restarts the computer.
    const has = guest && computerShared(guest.Mounts)
    if (has && shared && sharedExceeds(has, shared)) {
      return reply.code(409).send({ error: 'Restart the computer to apply its shared folder setting' })
    }
    // Nobody gets the desktop while an earlier takeover's clipboard is still being cleared.
    // The agent does not get it back at all until that has worked. The owner may, because the text is the owner's.
    if (!await clipboardCleared(id) && mode === 'run') {
      return reply.code(409).send({ error: 'The desktop clipboard could not be cleared after takeover. Restart the computer.' })
    }
    if (leases.get(id) !== lease || halted.has(id)) return reply.code(409).send({ error: 'The lease was revoked' })
    acquired = true
    return { key: lease.key, until: lease.until, shared: has }
  } finally {
    if (!acquired && leases.get(id) === lease) leases.delete(id)
  }
})
// The dispatcher renews its lease while the task runs. A lease that is no longer renewed frees the desktop.
app.post<{ Params: { id: string; key: string } }>('/agents/:id/lease/:key/renew', async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  const lease = state(id)
  if (lease?.mode !== 'run' || lease.key !== request.params.key) return reply.code(409).send({ error: 'An active run lease is required' })
  lease.until = Date.now() + runLease
  return { until: lease.until }
})
app.delete<{ Params: { id: string; key: string } }>('/agents/:id/lease/:key', async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  const lease = state(id)
  if (lease?.key !== request.params.key) return reply.code(204).send()
  if (!authorized(lease.mode, request.headers.authorization)) return reply.code(403).send({ error: 'Invalid lease role' })
  const deadline = Date.now() + 28_000
  while (lease.busy && leases.get(id) === lease && Date.now() < deadline) await delay(50)
  if (leases.get(id) !== lease) return reply.code(204).send()
  if (lease.busy) return reply.code(409).send({ error: 'A tool is still finishing' })
  for (const client of lease.clients) client.terminate()
  if (lease.mode === 'owner') {
    await capture(id, ['pkill', '-KILL', '-u', shell], shell).catch(() => {})
    await clearClipboard(id)
  }
  if (leases.get(id) === lease) {
    leases.delete(id)
    if (lease.mode === 'run') broadcastPointer(id, null)
  }
  return reply.code(204).send()
})

// The clipboard follows desktop control. With a lease key the caller must hold owner control.
// Without one, the owner must not hold it, so a private takeover stays private.
async function useClipboard<T>(id: string, key: string | undefined, reply: FastifyReply, action: () => Promise<T>) {
  const lease = state(id)
  if (halted.has(id)) return reply.code(409).send({ error: 'Resume the agent to use its clipboard' })
  if (key ? lease?.mode !== 'owner' || lease.key !== key : lease?.mode === 'owner') {
    return reply.code(409).send({ error: key ? 'Take over the desktop to use its clipboard' : 'Release desktop takeover before using the clipboard' })
  }
  if (key && lease?.busy) return reply.code(409).send({ error: 'The clipboard is busy. Try again.' })
  // Releasing control waits for a busy lease, so its clipboard clearing cannot be overtaken by this write.
  if (key && lease) lease.busy = true
  try {
    if (await checkComputer(id) !== 'running') return reply.code(409).send({ error: 'Start the computer to use its clipboard' })
    // An MCP client never reads or replaces a clipboard that still holds what the owner left.
    if (!key && !await clipboardCleared(id)) return needsRestart(reply)
    return await action()
  } finally {
    if (key && lease) lease.busy = false
  }
}
app.get<{ Params: { id: string; key?: string } }>('/agents/:id/clipboard/:key?', async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  return useClipboard(id, request.params.key, reply, async () => {
    const result = await capture(id, xsel('--output'), desk, 4 * clipboardLimit)
    if (result.exitCode === 127) return needsRestart(reply)
    if (result.exitCode !== 0) throw new Error('Clipboard read failed')
    // A takeover that began during the read keeps what the owner may have copied since.
    if (!request.params.key && state(id)?.mode === 'owner') {
      return reply.code(409).send({ error: 'Release desktop takeover before using the clipboard' })
    }
    const text = result.output.toString()
    if (result.truncated || text.length > clipboardLimit) {
      return reply.code(413).send({ error: 'The desktop clipboard holds more than 20,000 characters' })
    }
    return { text }
  })
})
app.put<{ Params: { id: string; key?: string } }>('/agents/:id/clipboard/:key?', { bodyLimit: clipboardRequest }, async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  const { text } = z.object({ text: clipboardText }).parse(request.body)
  return useClipboard(id, request.params.key, reply, async () => {
    const result = text ? await capture(id, xsel('--input'), desk, 1024, Buffer.from(text)) : await capture(id, xsel('--clear'))
    if (result.exitCode === 127) return needsRestart(reply)
    if (result.exitCode !== 0) throw new Error('Clipboard write failed')
    return reply.code(204).send()
  })
})

app.post<{ Params: { id: string; key: string } }>('/agents/:id/tools/:key', async (request, reply) => {
  const id = idSchema.parse(request.params.id)
  const lease = state(id)
  const tool = tools.parse(request.body)
  if (lease?.mode !== 'run' || lease.key !== request.params.key || lease.busy) {
    return reply.code(409).send({ error: 'An active run lease is required' })
  }
  lease.busy = true
  try {
    switch (tool.name) {
      case 'screenshot': {
        const frame = await capture(id, ['timeout', '12', 'import', '-window', 'root', '-quality', '68', 'jpeg:-'], desk, 2 * 1024 * 1024)
        if (frame.exitCode || frame.truncated) throw new Error('Screenshot failed')
        return { image: frame.output.toString('base64') }
      }
      case 'web': {
        // Playwright may still be waiting for navigation after the request pipe closes.
        const result = await capture(id, ['timeout', '24', '/bin/sh', '-c',
          'printf "%s" "$1" | socat -t 23 - UNIX-CONNECT:/tmp/openborg-xdg/browser.sock,shut-down',
          'openborg', JSON.stringify({ ...tool, trackPointer: tool.action === 'click' })])
        if (result.exitCode || result.truncated) return { text: 'Browser automation failed' }
        const response = result.output.toString()
        if (tool.action !== 'click') return { text: response }
        let browserReply
        try { browserReply = JSON.parse(response) } catch { return { text: response } }
        if (!browserReply || typeof browserReply !== 'object') return { text: response }
        const { pointer, ...page } = browserReply
        const coordinates = pointerCoordinates.safeParse(pointer)
        if (coordinates.success && state(id) === lease && !halted.has(id)) {
          broadcastPointer(id, coordinates.data)
        }
        return { text: JSON.stringify(page) }
      }
      case 'shell': {
        try {
          const result = await capture(id, ['timeout', '--kill-after=2', '18', '/bin/bash', '-c', tool.command], shell)
          return { text: JSON.stringify({ stdout: result.output.toString(), stderr: result.errors, exitCode: result.exitCode, truncated: result.truncated }) }
        } finally {
          await capture(id, ['pkill', '-KILL', '-u', shell], shell)
        }
      }
      case 'click': {
        const inputResult = await input(id, ['mousemove', String(tool.x), String(tool.y), 'click', '1'])
        if (inputResult.text === 'Desktop input sent' && state(id) === lease && !halted.has(id)) {
          broadcastPointer(id, { x: tool.x, y: tool.y })
        }
        return inputResult
      }
      case 'type':
        return await input(id, ['type', '--clearmodifiers', '--delay', '1', '--', tool.text])
      case 'key':
        return await input(id, ['key', '--clearmodifiers', tool.key])
    }
  } finally {
    lease.busy = false
    // A page the task opened is what fills a computer, so its memory is looked at here, with nobody watching.
    void computerUsage(id)
  }
})

async function input(id: string, args: string[]) {
  const result = await capture(id, ['timeout', '10', 'xdotool', ...args])
  return { text: result.exitCode === 0 ? 'Desktop input sent' : 'Desktop input failed' }
}

app.server.on('upgrade', (req, socket, head) => {
  const path = new URL(req.url ?? '/', 'http://runtime').pathname
  const match = /^\/agents\/([0-9a-f-]+)\/(watch|pointer|control|terminal)$/.exec(path)
  if (!match || !idSchema.safeParse(match[1]).success || !authorized('owner', req.headers.authorization)) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    return
  }
  const [, id, mode] = match
  const lease = state(id)
  const readOnly = mode === 'watch' || mode === 'pointer'
  if (halted.has(id) || (readOnly && lease?.mode === 'owner') || (!readOnly &&
      (lease?.mode !== 'owner' || lease.key !== req.headers['x-openborg-lease']))) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    return
  }
  ws.handleUpgrade(req, socket, head, async client => {
    if (readOnly) {
      const pool = mode === 'pointer' ? pointerWatchers : watchers
      let viewers = pool.get(id)
      if (!viewers) pool.set(id, viewers = new Set())
      viewers.add(client)
      client.on('close', () => {
        viewers.delete(client)
        if (!viewers.size) pool.delete(id)
      })
    } else {
      lease?.clients.add(client)
      client.on('close', () => lease?.clients.delete(client))
    }
    client.on('error', () => client.terminate())
    // Watching, controlling and the terminal use the computer, from when they open until they close.
    used(id)
    client.on('close', () => used(id))
    if (mode === 'pointer') {
      client.on('message', () => client.close(1008, 'Pointer stream is read only'))
      return
    }
    // Why this side ended a desktop session, which the owner sees as a desktop that disconnected. A session the
    // owner's page closed first is not written, nor one that ends because the owner stops the computer.
    const dropped = (reason: string) => {
      if (mode === 'terminal' || client.readyState !== WebSocket.OPEN || lifecycle.has(id) || halted.has(id)) return
      const written = sparing('desktop:' + id)
      if (written) {
        systemLog('warn', 'desktop.closed', { agent: id, mode, reason: written === true ? reason
          : 'More desktop sessions of this computer ended in this minute. They are not written one by one.' })
      }
    }
    let forward: ((data: Buffer) => void) | undefined
    const pending: Buffer[] = []
    let pendingSize = 0
    client.on('message', data => {
      if (!Buffer.isBuffer(data)) return
      if (forward) return forward(data)
      pendingSize += data.length
      if (pendingSize > 128 * 1024) client.terminate()
      else pending.push(data)
    })
    try {
      const argv = mode === 'terminal' ? ['/bin/bash', '-l']
        : ['socat', '-', 'UNIX-CONNECT:/tmp/openborg-xdg/' + (mode === 'watch' ? 'watch.sock' : 'control.sock')]
      const process = await exec(id, argv, desk, mode === 'terminal', true)
      const stream = await process.start({ Tty: mode === 'terminal', hijack: true, stdin: true })
      if (client.readyState !== WebSocket.OPEN) return stream.destroy()
      stream.on('error', failure => {
        dropped(failureText(failure))
        client.terminate()
      })
      stream.on('end', () => {
        dropped('The computer closed the session.')
        client.close()
      })
      client.on('close', () => stream.destroy())
      if (mode === 'terminal') await process.resize({ h: 25, w: 90 }).catch(() => {})
      const output = new Writable({ write(chunk: Buffer, _encoding, done) {
        if (client.readyState !== WebSocket.OPEN) client.terminate()
        else if (client.bufferedAmount > 4 * 1024 * 1024) {
          dropped('The page did not take the desktop’s picture as fast as it came.')
          client.terminate()
        } else client.send(chunk)
        done()
      } })
      if (mode === 'terminal') stream.pipe(output)
      else docker.modem.demuxStream(stream, output, new Writable({ write(_chunk, _encoding, done) { done() } }))
      forward = data => {
        if (stream.write(data)) return
        dropped('The computer did not take the keyboard and mouse as fast as they came.')
        client.terminate()
      }
      for (const data of pending) forward(data)
      pending.length = 0
    } catch (failure) {
      dropped(failureText(failure))
      client.close(1011, 'Desktop computer unavailable')
    }
  })
})
const watchers = new Map<string, Set<WebSocket>>()
app.addHook('onSend', async (request, reply) => {
  if (request.method === 'POST' && request.url.endsWith('/lease') && reply.statusCode === 200) {
    const id = (request.params as { id: string }).id
    if (state(id)?.mode === 'owner') {
      for (const client of watchers.get(id) ?? []) client.terminate()
      for (const client of pointerWatchers.get(id) ?? []) client.terminate()
    }
  }
})

const networks = await docker.listNetworks({ filters: { label: ['org.openborg.agent'] } })
for (const network of networks) {
  const id = network.Labels?.['org.openborg.agent']
  if (id && network.Name === agentNetwork(id) && idSchema.safeParse(id).success) await ensureNetwork(id)
}
await app.listen({ host: '0.0.0.0', port: 3091 })
systemLog('info', 'service.started', { version: openborgVersion })
