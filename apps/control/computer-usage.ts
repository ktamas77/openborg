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

// What one agent computer may use. A large site can fill the default memory, and the computer then starts again.
// Docker allows as much swap again as memory when it is not told otherwise, and that stays as it was.
export function computerLimits(env: Record<string, string | undefined>) {
  const megabytes = env.OPENBORG_COMPUTER_MEMORY_MB || '1536', processors = env.OPENBORG_COMPUTER_CPUS || '2'
  // Chromium and the desktop do not start in less than a gigabyte.
  if (!/^\d{4,6}$/.test(megabytes) || Number(megabytes) < 1024 || Number(megabytes) > 262144) {
    throw new Error('OPENBORG_COMPUTER_MEMORY_MB must be a whole number of megabytes from 1024 to 262144')
  }
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(processors) || Number(processors) < 1 || Number(processors) > 256) {
    throw new Error('OPENBORG_COMPUTER_CPUS must be a number of processors from 1 to 256')
  }
  return { Memory: Number(megabytes) * 2 ** 20, MemorySwap: Number(megabytes) * 2 ** 21, NanoCpus: Math.round(Number(processors) * 1e9) }
}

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
