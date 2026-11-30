import { runtime, RuntimeError } from './runtime.ts'

export async function changeComputer(agent: {
  id: string; resolution: string; browser_profile: string; halt_state: string; work_paused: boolean
}, action: 'start' | 'stop' | 'restart') {
  if (agent.halt_state !== 'enabled') throw new RuntimeError(409, 'Resume the agent before changing its computer')
  const computer = await runtime('/agents/' + agent.id, 'POST', {
    action, resolution: agent.resolution, profile: agent.browser_profile,
  })
  return { ...computer, haltState: agent.halt_state, workPaused: agent.work_paused }
}
