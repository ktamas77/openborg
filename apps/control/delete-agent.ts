import type { PoolClient } from 'pg'
import { z } from 'zod'
import { db, transaction } from './db.ts'
import { runtime, RuntimeError } from './runtime.ts'

export const confirmAgentName = z.string().min(1).max(80)

export async function requestAgentDeletion(client: PoolClient, id: string, confirmName: string) {
  const { rows: [agent] } = await client.query('SELECT name,halt_state,resolution,browser_profile FROM agents WHERE id=$1 FOR UPDATE', [id])
  if (!agent) throw new RuntimeError(404, 'Agent not found')
  if (agent.name !== confirmName) throw new RuntimeError(409, 'Enter the current agent name to confirm deletion')
  if (agent.halt_state !== 'deleting') {
    const active = await client.query("SELECT 1 FROM runs WHERE agent_id=$1 AND status IN ('queued','running')", [id])
    if (active.rowCount) throw new RuntimeError(409, 'Finish or cancel the current task before deleting this agent')
    if (agent.halt_state === 'stopping') throw new RuntimeError(409, 'Wait for the emergency stop to finish')
    if (agent.halt_state === 'enabled') {
      await runtime('/agents/' + id, 'POST', { action: 'stop', resolution: agent.resolution, profile: agent.browser_profile })
    }
    await client.query("UPDATE agents SET halt_state='deleting' WHERE id=$1", [id])
  }
  return { id, status: 'deleting' }
}

// Keep the committed deletion intent until both Docker and PostgreSQL have finished.
export async function finishAgentDeletion(id: string) {
  const pending = await db.query("SELECT 1 FROM agents WHERE id=$1 AND halt_state='deleting'", [id])
  if (!pending.rowCount) return
  await runtime('/agents/' + id, 'DELETE')
  await transaction(async client => {
    const agent = await client.query("SELECT id FROM agents WHERE id=$1 AND halt_state='deleting' FOR UPDATE", [id])
    if (!agent.rowCount) return
    const runs = 'SELECT id FROM runs WHERE agent_id=$1'
    const events = 'SELECT event_id FROM slack_events WHERE binding_id IN (SELECT id FROM slack_bindings WHERE agent_id=$1) OR run_id IN (' + runs + ')'
    await client.query('DELETE FROM slack_reactions WHERE event_id IN (' + events + ')', [id])
    await client.query('DELETE FROM slack_events WHERE event_id IN (' + events + ')', [id])
    for (const table of ['slack_file_shares', 'agent_rename_proposals', 'notification_outbox', 'slack_approvals', 'sheets_approvals']) {
      await client.query('DELETE FROM ' + table + ' WHERE run_id IN (' + runs + ')', [id])
    }
    await client.query('DELETE FROM automation_occurrences WHERE automation_id IN (SELECT id FROM automations WHERE agent_id=$1)', [id])
    await client.query('DELETE FROM teamwork_activity WHERE sender=$1 OR recipient=$1', [id])
    await client.query('DELETE FROM teamwork_grants WHERE sender=$1 OR recipient=$1', [id])
    await client.query('DELETE FROM teamwork_coordinator WHERE agent_id=$1', [id])
    await client.query('UPDATE mcp_access_keys SET agents=array_remove(agents,$1) WHERE $1=ANY(agents)', [id])
    await client.query("UPDATE mcp_agent_requests SET agent_id=NULL,requested_name='' WHERE agent_id=$1", [id])
    for (const table of ['agent_pull_requests', 'runs', 'automations', 'browser_profiles', 'slack_bindings', 'vault_grants', 'spending_limits']) {
      await client.query('DELETE FROM ' + table + ' WHERE agent_id=$1', [id])
    }
    await client.query('DELETE FROM agents WHERE id=$1', [id])
  })
}
