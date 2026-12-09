import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

// OpenBorg's own record of what an installation did: services starting and stopping, sign-ins, the owner's changes,
// computers, tasks, and errors. Each service appends one JSON line for each entry to its own file for the day, and
// prints the same line, so `docker compose logs` shows it too. An entry carries no request body, prompt, reply,
// file or screen content, and the secrets this service was configured with are masked wherever they turn up.

export type LogLevel = 'info' | 'warn' | 'error'
export type LogDetail = Record<string, string | number | boolean | null | undefined>
export type LogEntry = { time: string; service: string; level: LogLevel; event: string } & Record<string, string | number | boolean>

const dayFile = /^([a-z][a-z-]*)-(\d{4}-\d{2}-\d{2})\.log$/
// Sign-ins, the owner's requests, what an MCP key changed, and service starts and stops. The last quarter of a
// day's file is theirs alone.
const audit = /^(owner\.|service\.|(api|mcp)\.request$)/

// Failures that someone without a session or with a bad key can cause as often as they like. A few a minute are
// written for each name. The answer is true for those, 'last' for the one that should say the rest are left out, and
// false after it. ponytail: one small record for each name and never removed, which holds while names are key IDs.
const bursts = new Map<string, { minute: number; count: number }>()
export function sparing(name: string, now = Date.now(), limit = 5): boolean | 'last' {
  const minute = Math.floor(now / 60_000)
  let burst = bursts.get(name)
  if (burst?.minute !== minute) bursts.set(name, burst = { minute, count: 0 })
  return ++burst.count <= limit || (burst.count === limit + 1 && 'last')
}

// The values this service must never write down: what its environment holds under a secret's name, and the
// password inside an address such as the database's.
function configuredSecrets(env: NodeJS.ProcessEnv) {
  const secrets = new Set<string>()
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < 8 || !/PASSWORD|TOKEN|SECRET|KEY|DATABASE_URL/.test(name)) continue
    secrets.add(value)
    const password = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:([^/\s@]+)@/i.exec(value)?.[1]
    if (password && password.length >= 8) secrets.add(password)
  }
  return [...secrets].sort((a, b) => b.length - a.length)
}

// Credentials this service was never told about still have a shape: provider and Slack and GitHub tokens,
// a bearer token, and the password in an address.
const tokenShapes = /\b(?:sk-[\w-]{16,}|xox[abeprs]-[\w-]{10,}|gh[opsu]_\w{20,}|github_pat_\w{20,}|AIza[\w-]{20,})|(?<=\bBearer\s+)[\w.~+/-]{16,}|(?<=:\/\/[^\s/:@]*:)[^\s/@]+(?=@)/g

export function openSystemLog(options: {
  folder: string; service: string; days?: number; maxBytes?: number
  env?: NodeJS.ProcessEnv; now?: () => Date; echo?: (line: string) => void
}) {
  const { folder, service, days = 14, maxBytes = 8 * 1024 * 1024, now = () => new Date(), echo = line => console.log(line) } = options
  const secrets = configuredSecrets(options.env ?? process.env)
  let day = ''
  let written = 0
  let limited = false

  // Error text comes from other programs and other computers, so it is cleaned before it is kept.
  function clean(text: string) {
    for (const secret of secrets) text = text.replaceAll(secret, '[secret]')
    // eslint-disable-next-line no-control-regex
    return text.replace(tokenShapes, '[secret]').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 600)
  }

  // Removes this service's files from before the days it keeps.
  function prune(today: string) {
    const oldest = new Date(Date.parse(today) - (days - 1) * 86_400_000).toISOString().slice(0, 10)
    for (const name of readdirSync(folder)) {
      const [, owner, date] = dayFile.exec(name) ?? []
      if (owner === service && date < oldest) unlinkSync(join(folder, name))
    }
  }

  // ponytail: one synchronous append for each entry. Entries are a few a minute; buffer them if that ever changes.
  return function systemLog(level: LogLevel, event: string, detail: LogDetail = {}) {
    const time = now().toISOString()
    const entry: Record<string, string | number | boolean> = { time, service, level, event }
    for (const [key, value] of Object.entries(detail)) {
      if (value === undefined || value === null || value === '' || key in entry) continue
      entry[key] = typeof value === 'string' ? clean(value) : value
    }
    const line = JSON.stringify(entry)
    echo(line)
    // The log is a record, not something a service depends on. A line that cannot be kept is still in the
    // container's output.
    try {
      const file = join(folder, `${service}-${time.slice(0, 10)}.log`)
      if (day !== time.slice(0, 10)) {
        mkdirSync(folder, { recursive: true })
        written = statSync(file, { throwIfNoEntry: false })?.size ?? 0
        day = time.slice(0, 10)
        limited = false
        try { prune(day) } catch { /* an old file that will not go must not stop today's entries */ }
      }
      // A day's file has a size limit, so a fault that repeats cannot fill the disk. Its last quarter takes only the
      // audit entries, so neither a fault nor requests from someone who is not signed in can crowd those out.
      if (written > maxBytes) return
      const size = Buffer.byteLength(line) + 1
      const kept = audit.test(event)
      if (written + size <= (kept ? maxBytes : maxBytes * 0.75)) {
        appendFileSync(file, line + '\n')
        written += size
      } else if (kept || !limited) {
        const note = JSON.stringify({ time, service, level: 'warn', event: kept ? 'log.full' : 'log.limited', message: kept
          ? 'Nothing more is written to this file today.'
          : 'For the rest of today this file takes only sign-ins, the owner’s requests, changes through MCP keys, and service starts and stops.' })
        appendFileSync(file, note + '\n')
        written = kept ? maxBytes + 1 : written + Buffer.byteLength(note) + 1
        limited = true
      }
    } catch { /* see above */ }
  }
}

// The newest entries first, from every service's files. `before` is the time of the oldest entry already shown.
export function readSystemLog(folder: string, { query = '', agent = '', problems = false, before = '', limit = 200 } = {}) {
  const files = new Map<string, string[]>()
  let names: string[] = []
  try { names = readdirSync(folder) } catch { /* nothing has been written yet */ }
  for (const name of names) {
    const date = dayFile.exec(name)?.[2]
    if (date && (!before || date <= before.slice(0, 10))) files.set(date, [...files.get(date) ?? [], name])
  }
  const wanted = query.trim().toLowerCase()
  const dates = [...files.keys()].sort().reverse()
  const entries: LogEntry[] = []
  // ponytail: reads each day's files whole, which the size limit of a day keeps small. Index them if that grows.
  while (dates.length && entries.length <= limit) {
    const found: LogEntry[] = []
    for (const name of files.get(dates.shift()!)!) {
      let text = ''
      try { text = readFileSync(join(folder, name), 'utf8') } catch { /* removed while reading */ }
      for (const line of text.split('\n')) {
        if (!line || (wanted && !line.toLowerCase().includes(wanted))) continue
        let entry: LogEntry
        try { entry = JSON.parse(line) } catch { continue }
        if (typeof entry?.time !== 'string' || (before && entry.time >= before) || (problems && entry.level === 'info')) continue
        if (agent && entry.agent !== agent) continue
        found.push(entry)
      }
    }
    entries.push(...found.sort((a, b) => a.time < b.time ? 1 : a.time > b.time ? -1 : 0))
  }
  // A page never ends between entries of the same instant, so the next page can start from a time alone.
  let end = Math.min(limit, entries.length)
  while (end && end < entries.length && entries[end].time === entries[end - 1].time) end++
  return { entries: entries.slice(0, end), more: entries.length > end || dates.length > 0 }
}

export const logFolder = '/var/log/openborg'
let write = openSystemLog({ folder: logFolder, service: 'openborg' })
export const systemLog = (level: LogLevel, event: string, detail?: LogDetail) => write(level, event, detail)

// What a failure said, for an entry. A failure can be anything a program threw.
export const failureText = (failure: unknown) => failure instanceof Error
  ? (failure.name === 'Error' ? '' : failure.name + ': ') + failure.message : String(failure)

// For a condition that is checked again and again. True when it has started or changed, which is when to write it
// down, and false for as long as it stays the same.
const standing = new Map<string, string>()
export function logChanged(key: string, state: string) {
  if (standing.get(key) === state) return false
  standing.set(key, state)
  return true
}
// True when the condition had been written down, so its end can be too.
export const logCleared = (key: string) => standing.delete(key)

// Names the service that writes from here on, and records a stop and an error nothing handled.
export function logService(service: string, stop: () => void) {
  write = openSystemLog({ folder: logFolder, service })
  process.on('uncaughtExceptionMonitor', failure => systemLog('error', 'service.crashed', { message: failureText(failure) }))
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      systemLog('info', 'service.stopping', { signal })
      stop()
    })
  }
}
