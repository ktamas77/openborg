import { z } from 'zod'
import { db } from './db.ts'

export const agentName = z.string().trim().min(1).max(80).refine(name => !/\p{Cc}/u.test(name), 'Enter a single-line name')

export async function proposeAgentName(run: string, input: unknown) {
  const proposed = z.object({ name: agentName }).safeParse(input)
  if (!proposed.success) return { text: 'Use a single-line agent name of 1 to 80 characters.' }
  const result = await db.query(`
    INSERT INTO agent_rename_proposals (run_id,original,name,status)
    SELECT r.id,a.name,$2,'pending'
    FROM runs r JOIN agents a ON a.id=r.agent_id
    WHERE r.id=$1 AND r.status='running' AND NOT r.cancel_requested AND a.halt_state='enabled' AND a.name <> $2
    ON CONFLICT DO NOTHING
  `, [run, proposed.data.name])
  return { text: result.rowCount ? 'Name proposed. The owner can review it in the OpenBorg conversation.' : 'No new name was proposed.' }
}
