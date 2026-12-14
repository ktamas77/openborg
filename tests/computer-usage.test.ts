import assert from 'node:assert/strict'
import { test } from 'node:test'
import { budgetText, computerLimits, computersBudget, fitsBudget, memoryChoices, memoryRange, memoryText, nearlyFull, processorText, stillFull, usageFrom, withMemory } from '../apps/control/computer-usage.ts'

const MiB = 2 ** 20
const reading = (cpu: number, usage: number, cache = 0, limit = 1536 * MiB) => ({
  cpu_stats: { cpu_usage: { total_usage: cpu } }, memory_stats: { usage, limit, stats: { inactive_file: cache } },
})

test('processor use is the time used between two readings, as a share of one processor', () => {
  const first = usageFrom(reading(5e9, 900 * MiB), undefined, 10_000)
  assert.equal(first.usage.cpu, undefined, 'a first reading has nothing to compare with')
  // 1.5 seconds of processor time in one second is one and a half processors.
  assert.equal(usageFrom(reading(6.5e9, 900 * MiB), first.sample, 11_000).usage.cpu, 150)
  assert.equal(usageFrom(reading(5e9, 900 * MiB), first.sample, 12_000).usage.cpu, 0)
})

test('a computer that started again in between has no processor figure until its next reading', () => {
  const before = usageFrom(reading(9e9, 900 * MiB), undefined, 10_000)
  const after = usageFrom(reading(1e9, 300 * MiB), before.sample, 11_000)
  assert.equal(after.usage.cpu, undefined)
  assert.equal(usageFrom(reading(1.2e9, 300 * MiB), after.sample, 12_000).usage.cpu, 20)
  assert.equal(usageFrom(reading(2e9, 300 * MiB), after.sample, after.sample.at).usage.cpu, undefined, 'no time has passed')
})

test('memory leaves out the file cache the kernel gives back, and never goes below nothing', () => {
  assert.deepEqual(usageFrom(reading(0, 1000 * MiB, 200 * MiB), undefined, 0).usage,
    { cpu: undefined, memory: 800 * MiB, memoryLimit: 1536 * MiB })
  assert.equal(usageFrom(reading(0, 100 * MiB, 200 * MiB), undefined, 0).usage.memory, 0)
  // Docker on the older control group layout names the figure differently.
  assert.equal(usageFrom({ memory_stats: { usage: 500 * MiB, stats: { total_inactive_file: 100 * MiB } } }, undefined, 0).usage.memory, 400 * MiB)
})

test('a container that is stopping answers with nothing, and that reads as no use', () => {
  assert.deepEqual(usageFrom({}, undefined, 0).usage, { cpu: undefined, memory: 0, memoryLimit: 0 })
})

test('the workspace says how full a computer is and warns before memory runs out', () => {
  assert.equal(processorText(undefined), '…')
  assert.equal(processorText(37), '37%')
  assert.equal(memoryText({ memory: 720 * MiB, memoryLimit: 1536 * MiB }), '720 MB of 1.5 GB')
  assert.equal(memoryText({ memory: 1172 * MiB, memoryLimit: 1536 * MiB }), '1.1 GB of 1.5 GB')
  // A service has no limit of its own, and Docker then reports all the memory it has.
  assert.equal(memoryText({ memory: 90 * MiB, memoryLimit: 8 * 2 ** 30 }, 8 * 2 ** 30), '90 MB')
  assert.equal(memoryText({}), '0 MB')
  assert.equal(nearlyFull({ memory: 1420 * MiB, memoryLimit: 1536 * MiB }), true)
  assert.equal(nearlyFull({ memory: 1172 * MiB, memoryLimit: 1536 * MiB }), false)
  assert.equal(nearlyFull({ memory: 500 * MiB }), false, 'no limit, nothing to fill')
  // The system log entry ends only when the computer has clearly got room again.
  assert.equal(nearlyFull({ memory: 1300 * MiB, memoryLimit: 1536 * MiB }, 0.8), true)
  assert.equal(nearlyFull({ memory: 1200 * MiB, memoryLimit: 1536 * MiB }, 0.8), false)
})

test('a computer gets 1.5 GB and two processors unless the installation says otherwise', () => {
  assert.deepEqual(computerLimits({}), { Memory: 1536 * MiB, MemorySwap: 3072 * MiB, NanoCpus: 2e9 })
  // Compose passes a setting that was left out as an empty value.
  assert.deepEqual(computerLimits({ OPENBORG_COMPUTER_MEMORY_MB: '', OPENBORG_COMPUTER_CPUS: '' }), computerLimits({}))
  assert.deepEqual(computerLimits({ OPENBORG_COMPUTER_MEMORY_MB: '3072', OPENBORG_COMPUTER_CPUS: '1.5' }),
    { Memory: 3072 * MiB, MemorySwap: 6144 * MiB, NanoCpus: 1.5e9 })
  // Chromium and the desktop do not start in less, and a typing mistake should stop the service, not shrink every computer.
  for (const memory of ['512', '2g', '-1', '1536.5', '0x800', '999999999']) {
    assert.throws(() => computerLimits({ OPENBORG_COMPUTER_MEMORY_MB: memory }), /OPENBORG_COMPUTER_MEMORY_MB must be a whole number of megabytes from 1024 to 262144/, memory)
  }
  for (const processors of ['0', '0.5', 'two', '1000', '1e2', '2.']) {
    assert.throws(() => computerLimits({ OPENBORG_COMPUTER_CPUS: processors }), /OPENBORG_COMPUTER_CPUS must be a number of processors from 1 to 256/, processors)
  }
})

test('the memory chosen for one agent replaces what every computer gets, and nothing else', () => {
  const every = computerLimits({ OPENBORG_COMPUTER_CPUS: '1.5' })
  // Swap stays as much again as memory, as it is for every computer, and the processors are the installation's.
  assert.deepEqual(withMemory(every, 4096), { Memory: 4096 * MiB, MemorySwap: 8192 * MiB, NanoCpus: 1.5e9 })
  // An agent without a choice, and a request that leaves it out, get what every computer gets.
  assert.equal(withMemory(every, null), every)
  assert.equal(withMemory(every, undefined), every)
  assert.deepEqual(every, { Memory: 1536 * MiB, MemorySwap: 3072 * MiB, NanoCpus: 1.5e9 }, 'The installation’s limits are not changed in place')
  // One range holds for the environment and for an agent, so a computer cannot be chosen smaller than it starts in.
  assert.deepEqual(memoryRange, { least: 1024, most: 262144 })
  assert.throws(() => computerLimits({ OPENBORG_COMPUTER_MEMORY_MB: String(memoryRange.least - 1) }))
  assert.doesNotThrow(() => computerLimits({ OPENBORG_COMPUTER_MEMORY_MB: String(memoryRange.least) }))
  assert.doesNotThrow(() => computerLimits({ OPENBORG_COMPUTER_MEMORY_MB: String(memoryRange.most) }))
})

test('the workspace offers the amounts Docker has, and keeps one that was set elsewhere', () => {
  // Docker Desktop with 8 GB reports a little less than that.
  assert.deepEqual(memoryChoices(null, 7940), [2048, 3072, 4096, 6144])
  assert.deepEqual(memoryChoices(null, 8192), [2048, 3072, 4096, 6144, 8192])
  assert.deepEqual(memoryChoices(null, 1900), [], 'A small host offers only what every computer gets')
  assert.deepEqual(memoryChoices(null, 64000), [2048, 3072, 4096, 6144, 8192, 12288, 16384])
  // An MCP client set 2,500 MB. Saving the dialog without touching the choice keeps it.
  assert.deepEqual(memoryChoices(2500, 7940), [2048, 2500, 3072, 4096, 6144])
  assert.deepEqual(memoryChoices(4096, 7940), [2048, 3072, 4096, 6144], 'An offered amount is listed once')
  // Docker was given less memory after the choice was made. The choice still shows, so the owner sees what is set.
  assert.deepEqual(memoryChoices(6144, 3900), [2048, 3072, 6144])
})

test('a computer that fills up is written to the system log once, and again only after it had room', () => {
  const limit = 1536 * MiB
  // What the test stack read while a large site was opened in more tabs, closed, and opened again, as megabytes.
  const readings = [376, 790, 1381, 1442, 1390, 1436, 1524, 1300, 1235, 1210, 1380, 1100, 1390, 0]
  let full = false
  const written: number[] = []
  for (const megabytes of readings) {
    const now = stillFull(full, { memory: megabytes * MiB, memoryLimit: limit })
    if (now && !full) written.push(megabytes)
    full = now
  }
  // 1,381 is below nine tenths of 1,536 and 1,442 is above. 1,380 comes while the computer is still full, and
  // 1,390 after it had dropped to 1,100, below eight tenths.
  assert.deepEqual(written, [1442, 1390])
  assert.equal(stillFull(false, { memory: 1383 * MiB, memoryLimit: limit }), true, 'Nine tenths is full')
  assert.equal(stillFull(true, { memory: 1229 * MiB, memoryLimit: limit }), true, 'Eight tenths is still full')
  assert.equal(stillFull(true, { memory: 1228 * MiB, memoryLimit: limit }), false)
  assert.equal(stillFull(true, {}), false, 'A computer without a reading is not full')
})

test('a reading at the edges stays a number the workspace can show', () => {
  // Two readings in the same millisecond, a limit Docker did not report, and a counter that did not move.
  const first = usageFrom(reading(1e9, 0, 0, 0), undefined, 5000)
  assert.deepEqual(first.usage, { cpu: undefined, memory: 0, memoryLimit: 0 })
  assert.equal(nearlyFull(first.usage), false)
  assert.equal(memoryText(first.usage), '0 MB')
  assert.equal(usageFrom(reading(1e9, 0), first.sample, 8000).usage.cpu, 0)
  // A long gap between readings gives the average over it, not a spike.
  assert.equal(usageFrom(reading(1e9 + 60e9, 0), first.sample, 65_000).usage.cpu, 100)
  // More processors than one computer has is what a service without a limit can show.
  assert.equal(usageFrom(reading(1e9 + 8e9, 0), first.sample, 6000).usage.cpu, 800)
  assert.equal(processorText(800), '800%')
})

test('all running computers together get no more than the budget the installation sets', () => {
  const every = computerLimits({})
  // Without a setting there is no budget, as before, and every computer fits.
  assert.equal(computersBudget({}, every), undefined)
  assert.equal(computersBudget({ OPENBORG_COMPUTERS_MEMORY_MB: '' }, every), undefined)
  assert.equal(fitsBudget(undefined, 500 * 1024 * MiB, 1536 * MiB), true)
  assert.equal(computersBudget({ OPENBORG_COMPUTERS_MEMORY_MB: '4096' }, every), 4096 * MiB)
  assert.equal(computersBudget({ OPENBORG_COMPUTERS_MEMORY_MB: '1048576' }, every), 1048576 * MiB)
  for (const megabytes of ['512', '4g', '-4096', '4096.5', '0x1000', '99999999']) {
    assert.throws(() => computersBudget({ OPENBORG_COMPUTERS_MEMORY_MB: megabytes }, every), /OPENBORG_COMPUTERS_MEMORY_MB must be a whole number of megabytes from 1024 to 1048576/, megabytes)
  }
  // A budget smaller than one computer would never start any, so it stops the service instead.
  assert.throws(() => computersBudget({ OPENBORG_COMPUTERS_MEMORY_MB: '1024' }, every), /at least the memory of one computer/)
  assert.equal(computersBudget({ OPENBORG_COMPUTERS_MEMORY_MB: '1536' }, every), 1536 * MiB)
  // A computer fits when it and the running ones together are within the budget, exactly as well.
  assert.equal(fitsBudget(3072 * MiB, 1536 * MiB, 1536 * MiB), true)
  assert.equal(fitsBudget(3072 * MiB, 1536 * MiB, 1537 * MiB), false)
  assert.equal(fitsBudget(2048 * MiB, 0, 1536 * MiB), true)
  assert.equal(budgetText(2048 * MiB, 1536 * MiB, 1, 1536 * MiB),
    'Not enough memory for this computer. 1 running computer has 1,536 MB of the 2,048 MB all computers may use, and this one needs 1,536 MB. Stop a computer, or raise OPENBORG_COMPUTERS_MEMORY_MB.')
  assert.match(budgetText(4096 * MiB, 3072 * MiB, 2, 2048 * MiB), /^Not enough memory for this computer\. 2 running computers have 3,072 MB of the 4,096 MB/)
})
