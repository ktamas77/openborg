import type { PoolClient } from 'pg'
import { z } from 'zod'
import { memoryRange } from './computer-usage.ts'
import { db } from './db.ts'
import { runtime, RuntimeError } from './runtime.ts'
import { systemLog } from './system-log.ts'
import { sharedFolderOn } from './workspace-files.ts'

export async function changeComputer(agent: {
  id: string; resolution: string; browser_profile: string; shared_folder: string; computer_memory_mb: number | null; halt_state: string; work_paused: boolean
}, action: 'start' | 'stop' | 'restart', client: Pick<PoolClient, 'query'> = db) {
  if (agent.halt_state !== 'enabled') throw new RuntimeError(409, 'Resume the agent before changing its computer')
  const computer = await runtime('/agents/' + agent.id, 'POST', {
    action, resolution: agent.resolution, profile: agent.browser_profile, shared: agent.shared_folder, memory: agent.computer_memory_mb,
  })
  // The owner's choice outlasts a restart of OpenBorg: a computer left on starts again with it.
  await client.query('UPDATE agents SET computer_on = $2 WHERE id = $1', [agent.id, action !== 'stop'])
  return { ...computer, haltState: agent.halt_state, workPaused: agent.work_paused }
}

// The shared folder is on for all agents until the owner turns it off, here or through an MCP key that may. The
// switch holds for every task that starts afterwards. Docker cannot take a folder out of a running computer, so the
// runtime manager refuses a task on a computer that still has it, and restarts that computer first when nobody is
// there to do it.
export async function sharedFolderSwitch(enabled?: boolean, client: Pick<PoolClient, 'query'> = db) {
  const { rows: [was] } = await client.query<{ enabled: boolean }>('SELECT ' + sharedFolderOn + ' AS enabled')
  if (enabled === undefined || enabled === was.enabled) return was
  await client.query('INSERT INTO shared_folder (singleton, enabled) VALUES (true, $1) ON CONFLICT (singleton) DO UPDATE SET enabled = EXCLUDED.enabled', [enabled])
  systemLog('info', enabled ? 'shared-folder.turned-on' : 'shared-folder.turned-off')
  return { enabled }
}

// The megabytes of memory an agent's computer may be given, or null for what every computer gets.
export const memoryAmount = z.number().int().min(memoryRange.least).max(memoryRange.most).nullable()

// How much memory an agent's computer gets: what every computer gets, or the amount the owner chose for this agent,
// here or through an MCP key that may. The runtime manager knows the first and what Docker has, and gives a computer
// that exists its new amount. More reaches a running computer at once. Less waits until it is stopped.
export async function agentMemory(id: string, change?: { megabytes: number | null }, client: Pick<PoolClient, 'query'> = db) {
  const amounts = await runtime<{ standard: number; host: number; budget?: number }>('/memory')
  if (!change) {
    const { rows: [agent] } = await client.query<{ megabytes: number | null }>('SELECT computer_memory_mb AS megabytes FROM agents WHERE id=$1', [id])
    return { megabytes: agent.megabytes, ...amounts }
  }
  // As much as Docker has is no limit at all, and a computer without one can take the memory OpenBorg itself runs in.
  if (change.megabytes && change.megabytes > amounts.host) {
    throw new RuntimeError(400, `Docker has ${amounts.host} MB of memory. Choose less, or give Docker more memory.`)
  }
  // A computer larger than what all computers may have together would never start.
  if (change.megabytes && amounts.budget && change.megabytes > amounts.budget) {
    throw new RuntimeError(400, `All computers may use ${amounts.budget} MB together. Choose less, or raise OPENBORG_COMPUTERS_MEMORY_MB.`)
  }
  await client.query('UPDATE agents SET computer_memory_mb=$2 WHERE id=$1', [id, change.megabytes])
  const { waits } = await runtime<{ waits: boolean }>('/agents/' + id + '/memory', 'POST', { memory: change.megabytes })
  systemLog('info', 'computer.memory-set', { agent: id, megabytes: change.megabytes ?? amounts.standard, own: change.megabytes !== null, waits })
  return { megabytes: change.megabytes, ...amounts, waits }
}

// What each running computer and each service uses, and what Docker has. The runtime manager reads it from Docker.
// With a list of agents, as an MCP key limited to some agents has, only their computers are included.
export async function systemLoad(only: string[] | null = null, client: Pick<PoolClient, 'query'> = db) {
  const { rows } = await client.query<{ id: string; name: string }>(
    "SELECT id, name FROM agents WHERE halt_state<>'deleting' AND ($1::uuid[] IS NULL OR id=ANY($1)) ORDER BY created_at LIMIT 1000", [only])
  const load = await runtime<{ host: object; agents: { id: string }[]; services: object[] }>('/usage', 'POST', { agents: rows.map(agent => agent.id) })
  const names = new Map(rows.map(agent => [agent.id, agent.name]))
  return { ...load, agents: load.agents.map(agent => ({ ...agent, name: names.get(agent.id) })) }
}

// Installations made by the desktop app keep agents' computers on: a new agent's computer starts at once, and the
// ones the owner left on start again with OpenBorg. Others start a computer when a task or the owner needs it.
export const computersOn = (env: Record<string, string | undefined> = process.env) => /^(1|true|yes)$/i.test(env.OPENBORG_COMPUTERS_ON ?? '')
