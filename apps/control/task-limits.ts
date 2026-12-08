import type { PoolClient } from 'pg'

// One task may make a number of model calls (turns) and run for a number of minutes. Zero turns a limit off.
export const taskLimits = {
  turns: { variable: 'OPENBORG_MAX_TASK_TURNS', standard: 40, most: 1000 },
  minutes: { variable: 'OPENBORG_MAX_TASK_MINUTES', standard: 5, most: 1440 },
} as const
export type TaskLimit = keyof typeof taskLimits
export type TaskLimits = Record<TaskLimit, number>

// A server default from the environment. Each agent can override it.
export function taskLimit(kind: TaskLimit, setting: string | undefined) {
  const { variable, standard, most } = taskLimits[kind]
  if (!setting) return standard
  if (!/^(0|[1-9]\d{0,3})$/.test(setting) || Number(setting) > most) {
    throw new Error(variable + ' must be 0 or a whole number from 1 to ' + most)
  }
  return Number(setting)
}
export const taskLimitDefaults = (env: Record<string, string | undefined>): TaskLimits => ({
  turns: taskLimit('turns', env.OPENBORG_MAX_TASK_TURNS),
  minutes: taskLimit('minutes', env.OPENBORG_MAX_TASK_MINUTES),
})

export const limitMessage = (kind: TaskLimit, value: number) => 'This task reached its ' + value + (kind === 'turns' ? '-turn' : '-minute') +
  ' limit. Continue it or send a follow-up, and the agent picks it up where it stopped.'
// A later task reads this after the reply of a task that stopped at a limit.
export const stoppedNote = '(This task stopped at its limit before it was finished.)'
export const continuePrompt = 'Continue the previous task from where it stopped.'
export const notStopped = 'The latest task did not stop at a limit'

// The agent's latest task, when it stopped at a limit and can be continued.
export async function stoppedTask(client: Pick<PoolClient, 'query'>, agent: string) {
  const { rows: [latest] } = await client.query<{ id: string; limit_reached: TaskLimit | null }>(
    'SELECT id, limit_reached FROM runs WHERE agent_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1', [agent])
  return latest?.limit_reached ? latest.id : undefined
}
