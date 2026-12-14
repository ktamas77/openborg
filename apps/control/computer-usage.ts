// What a container uses, from the statistics Docker keeps for it, what an agent's computer may use, and how the
// workspace words both. The runtime manager reads and the web app shows, so the arithmetic is in one place.

// What Docker reports in one reading. Only the fields used here, all optional: a container that is stopping
// answers with some of them missing.
export type Reading = {
  cpu_stats?: { cpu_usage?: { total_usage?: number } }
  memory_stats?: { usage?: number; limit?: number; stats?: { inactive_file?: number; total_inactive_file?: number } }
}
// Processor use as a percentage of one processor, and memory in bytes. A first reading has no processor figure.
export type Usage = { cpu?: number; memory: number; memoryLimit: number }
// Processor time used so far in nanoseconds, and when that was read.
export type Sample = { at: number; cpu: number }

// The megabytes a computer may be given, by the environment for all of them or by the owner for one agent.
// Chromium and the desktop do not start in less than a gigabyte.
export const memoryRange = { least: 1024, most: 262144 }

// What one agent computer may use. A large site can fill the default memory, and the computer then starts again.
// Docker allows as much swap again as memory when it is not told otherwise, and that stays as it was.
export function computerLimits(env: Record<string, string | undefined>) {
  const megabytes = env.OPENBORG_COMPUTER_MEMORY_MB || '1536', processors = env.OPENBORG_COMPUTER_CPUS || '2'
  if (!/^\d{4,6}$/.test(megabytes) || Number(megabytes) < memoryRange.least || Number(megabytes) > memoryRange.most) {
    throw new Error(`OPENBORG_COMPUTER_MEMORY_MB must be a whole number of megabytes from ${memoryRange.least} to ${memoryRange.most}`)
  }
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(processors) || Number(processors) < 1 || Number(processors) > 256) {
    throw new Error('OPENBORG_COMPUTER_CPUS must be a number of processors from 1 to 256')
  }
  return { Memory: Number(megabytes) * 2 ** 20, MemorySwap: Number(megabytes) * 2 ** 21, NanoCpus: Math.round(Number(processors) * 1e9) }
}
// The memory all running computers of this installation may be given together, in bytes, or undefined for no such
// limit. Docker runs out of memory as a whole when computers that each fit their own limit together do not fit the
// host or the Docker VM, and then it ends processes of any computer or service. With this limit a computer that does
// not fit is not started, and a task for it waits.
export function computersBudget(env: Record<string, string | undefined>, each: { Memory: number }) {
  const megabytes = env.OPENBORG_COMPUTERS_MEMORY_MB
  if (!megabytes) return undefined
  if (!/^\d{4,7}$/.test(megabytes) || Number(megabytes) < memoryRange.least || Number(megabytes) > 4 * memoryRange.most) {
    throw new Error(`OPENBORG_COMPUTERS_MEMORY_MB must be a whole number of megabytes from ${memoryRange.least} to ${4 * memoryRange.most}`)
  }
  if (Number(megabytes) * 2 ** 20 < each.Memory) {
    throw new Error('OPENBORG_COMPUTERS_MEMORY_MB must be at least the memory of one computer, OPENBORG_COMPUTER_MEMORY_MB')
  }
  return Number(megabytes) * 2 ** 20
}
// Whether a computer that is to have `wanted` bytes fits next to the running computers, which have `others` bytes
// together. Without a budget every computer fits.
export const fitsBudget = (budget: number | undefined, others: number, wanted: number) => budget === undefined || others + wanted <= budget
// What a task or the owner reads when a computer does not fit. Megabytes, as the setting is written.
export function budgetText(budget: number, others: number, computers: number, wanted: number) {
  const mb = (bytes: number) => Math.round(bytes / 2 ** 20).toLocaleString('en-US') + ' MB'
  return `Not enough memory for this computer. ${computers === 1 ? '1 running computer has' : computers + ' running computers have'} ` +
    `${mb(others)} of the ${mb(budget)} all computers may use, and this one needs ${mb(wanted)}. ` +
    'Stop a computer, or raise OPENBORG_COMPUTERS_MEMORY_MB.'
}
// The memory the owner chose for one agent's computer, in place of what every computer gets. Swap stays as much again.
export const withMemory = <T extends { Memory: number; MemorySwap: number }>(limits: T, megabytes?: number | null): T =>
  megabytes ? { ...limits, Memory: megabytes * 2 ** 20, MemorySwap: megabytes * 2 ** 21 } : limits
// The amounts the workspace offers for one agent's computer, in megabytes. What every computer gets holds a few
// ordinary pages, and one large site fills it. An amount Docker does not have is not offered. One that was set
// through MCP or the API is, so that saving the dialog keeps it.
const offered = [2048, 3072, 4096, 6144, 8192, 12288, 16384]
export const memoryChoices = (megabytes: number | null, host: number) =>
  [...new Set([...offered.filter(amount => amount <= host), ...(megabytes ? [megabytes] : [])])].sort((a, b) => a - b)

// Processor use is the time used between two readings, so the first reading of a container has none. It is a
// percentage of one processor: 200 means two processors were busy. Memory leaves out the file cache the kernel
// gives back when asked, as `docker stats` does, so it shows what the programs themselves hold.
export function usageFrom(reading: Reading, last: Sample | undefined, now: number): { usage: Usage; sample: Sample } {
  const cpu = reading.cpu_stats?.cpu_usage?.total_usage ?? 0
  const memory = reading.memory_stats
  const cache = memory?.stats?.inactive_file ?? memory?.stats?.total_inactive_file ?? 0
  const elapsed = last ? (now - last.at) * 1e6 : 0
  return {
    usage: {
      // A counter that went backwards belongs to a container that started again in between.
      cpu: last && elapsed > 0 && cpu >= last.cpu ? Math.round((cpu - last.cpu) / elapsed * 100) : undefined,
      memory: Math.max(0, (memory?.usage ?? 0) - cache),
      memoryLimit: memory?.limit ?? 0,
    },
    sample: { at: now, cpu },
  }
}

// A computer this close to its limit has no room for another page. When memory runs out, it starts again.
export const nearlyFull = ({ memory = 0, memoryLimit = 0 }: Partial<Usage>, share = 0.9) => memoryLimit > 0 && memory >= memoryLimit * share
// For the system log, which writes a full computer down once. A computer that was full stays so until it is below
// eight tenths, so one that hovers at nine tenths is not written again with every reading.
export const stillFull = (was: boolean, usage: Partial<Usage>) => nearlyFull(usage, was ? 0.8 : 0.9)

export const size = (bytes: number) => bytes < 2 ** 30 ? Math.round(bytes / 2 ** 20) + ' MB' : (bytes / 2 ** 30).toFixed(1) + ' GB'
export const processorText = (cpu?: number) => cpu === undefined ? '…' : cpu + '%'
// A limit as large as everything Docker has is no limit, so only the use is shown.
export const memoryText = ({ memory = 0, memoryLimit = 0 }: Partial<Usage>, all = Infinity) =>
  memoryLimit && memoryLimit < all ? size(memory) + ' of ' + size(memoryLimit) : size(memory)
