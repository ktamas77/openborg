import { db } from './db.ts'
import { auditSlack, grantedSlack } from './vault.ts'
import { replyInSlackThread, SlackRateLimit, SlackRejected, slackNotify } from './slack.ts'
import { slackEventsEnabled } from './slack-events.ts'

export async function deliverNotification(signal: AbortSignal) {
  if (signal.aborted) return
  const { rows: [notice] } = await db.query<{
    run_id: string; agent_id: string; credential_id: string; channel: string; attempts: number
    status: string; automation: string; agent: string
    thread_ts: string | null; output: string; binding_current: boolean
  }>(`
    WITH next AS (
      SELECT n.run_id FROM notification_outbox n JOIN runs r ON r.id = n.run_id JOIN agents g ON g.id = r.agent_id
      WHERE n.state = 'pending' AND n.available_at <= now() AND g.halt_state = 'enabled'
      ORDER BY n.available_at FOR UPDATE OF n SKIP LOCKED LIMIT 1
    ), claimed AS (
      UPDATE notification_outbox n SET state = 'sending', attempts = n.attempts + 1
      FROM next WHERE n.run_id = next.run_id RETURNING n.*
    )
    SELECT c.run_id,c.credential_id,c.channel,c.attempts,r.agent_id,r.status,r.output,
      a.name AS automation,g.name AS agent,e.thread_ts,(b.id IS NOT NULL) AS binding_current
    FROM claimed c JOIN runs r ON r.id=c.run_id JOIN agents g ON g.id=r.agent_id
    LEFT JOIN automations a ON a.id=r.automation_id
    LEFT JOIN slack_events e ON e.run_id=r.id LEFT JOIN slack_bindings b ON b.id=e.binding_id
  `)
  if (!notice) return

  const finish = (state: string, error: string | null = null, retry = 0) => db.query(`
    UPDATE notification_outbox SET state=$2,error=$3,available_at=now()+$4::int*interval '1 second'
    WHERE run_id=$1 AND state='sending'
  `, [notice.run_id, state, error, retry])

  const operation = notice.thread_ts ? 'reply' : 'notification'
  if (notice.thread_ts && (!slackEventsEnabled || !notice.binding_current)) {
    await finish('failed', 'Slack channel connection no longer available')
    return
  }
  let authorized
  try { authorized = await grantedSlack(notice.credential_id, notice.agent_id, notice.channel, operation) }
  catch { await finish('failed', 'Could not open the Slack credential'); return }
  if (!authorized) { await finish('failed', 'Slack grant no longer available'); return }

  try {
    const delivery = AbortSignal.any([signal, AbortSignal.timeout(15000)])
    if (notice.thread_ts) {
      const message = notice.status === 'completed' ? notice.output.trim().slice(0, 3500) : ''
      await replyInSlackThread(authorized, notice.channel, notice.thread_ts, message || notice.agent + ' ' + notice.status + '.', delivery)
    } else {
      const message = 'OpenBorg: ' + notice.automation + ' (' + notice.agent + ') ' + notice.status + '.'
      await slackNotify(authorized, notice.channel, message, delivery)
    }
  } catch (failure) {
    if (failure instanceof SlackRateLimit && notice.attempts < 3) return finish('pending', 'Waiting for Slack rate limit', failure.seconds)
    if (failure instanceof SlackRejected || failure instanceof SlackRateLimit) await finish('failed', failure.message)
    else await finish('uncertain', 'Slack did not confirm delivery')
    await auditSlack('failed', notice.credential_id, notice.agent_id, notice.channel, operation)
    return
  }
  await finish('sent')
  await auditSlack('used', notice.credential_id, notice.agent_id, notice.channel, operation)
}
