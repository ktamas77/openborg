import type { PoolClient } from 'pg'
import { db } from './db.ts'
import { runtime, RuntimeError } from './runtime.ts'
import { systemLog } from './system-log.ts'
import { sharedFolderOn } from './workspace-files.ts'

export async function changeComputer(agent: {
  id: string; resolution: string; browser_profile: string; shared_folder: string; halt_state: string; work_paused: boolean
}, action: 'start' | 'stop' | 'restart') {
  if (agent.halt_state !== 'enabled') throw new RuntimeError(409, 'Resume the agent before changing its computer')
  const computer = await runtime('/agents/' + agent.id, 'POST', {
    action, resolution: agent.resolution, profile: agent.browser_profile, shared: agent.shared_folder,
  })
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
