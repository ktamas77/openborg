import { db } from './db.ts'
import { questionText, type TaskQuestion } from './question.ts'
import { auditSlack, grantedSlack } from './vault.ts'
import { replyInSlackThread, SlackRateLimit, SlackRejected, slackNotify } from './slack.ts'

export async function deliverNotification(signal: AbortSignal) {
  if (signal.aborted) return
  const { rows: [notice] } = await db.query<{
    run_id: string; agent_id: string; credential_id: string; channel: string; attempts: number
    status: string; automation: string; agent: string
    thread_ts: string | null; output: string; question: TaskQuestion | null; prompt: string; shared_conversation: string | null; mcp: boolean; starter_ts: string | null; binding_current: boolean
  }>(`
    WITH next AS (
      SELECT n.run_id FROM notification_outbox n JOIN runs r ON r.id = n.run_id JOIN agents g ON g.id = r.agent_id
      WHERE g.halt_state = 'enabled' AND n.available_at <= now() AND (
        n.state = 'pending' OR (n.state='sent' AND n.starter_ts IS NOT NULL AND NOT n.conversation_finished
          AND r.status IN ('completed','failed','cancelled','interrupted'))
      )
      ORDER BY n.available_at FOR UPDATE OF n SKIP LOCKED LIMIT 1
    ), claimed AS (
      UPDATE notification_outbox n SET state = 'sending', attempts = n.attempts + 1
      FROM next WHERE n.run_id = next.run_id RETURNING n.*
    )
    SELECT c.run_id,c.credential_id,c.channel,c.attempts,r.agent_id,r.status,r.output,r.question,r.prompt,r.mcp_key_id IS NOT NULL AS mcp,c.shared_conversation,c.starter_ts,
      a.name AS automation,g.name AS agent,e.thread_ts,(b.id IS NOT NULL) AS binding_current
    FROM claimed c JOIN runs r ON r.id=c.run_id JOIN agents g ON g.id=r.agent_id
    LEFT JOIN automations a ON a.id=r.automation_id
    LEFT JOIN slack_events e ON e.run_id=r.id
    LEFT JOIN slack_bindings b ON b.agent_id=r.agent_id AND b.credential_id=c.credential_id AND b.channel=c.channel
      AND (CASE WHEN c.shared_conversation IS NOT NULL THEN b.conversation_id=c.shared_conversation ELSE b.id=e.binding_id END)
  `)
  if (!notice) return

  const working = notice.shared_conversation !== null && notice.thread_ts === null && ['queued','running'].includes(notice.status)
  const finish = (state: string, error: string | null = null, retry = 0, message?: string) => db.query(`
    WITH delivered AS (
      UPDATE notification_outbox SET state=$2,error=$3,available_at=now()+$4::int*interval '1 second',
        starter_ts=CASE WHEN $2='sent' AND $6 THEN $5 ELSE starter_ts END,
        conversation_finished=conversation_finished OR ($2='sent' AND NOT $6),
        attempts=CASE WHEN $2='sent' AND $6 THEN 0 ELSE attempts END
      WHERE run_id=$1 AND state='sending' RETURNING run_id
    )
    UPDATE slack_events e SET reply_ts=$5 FROM delivered d WHERE e.run_id=d.run_id AND $5::text IS NOT NULL
  `, [notice.run_id, state, error, retry, message ?? null, working])

  const conversation = notice.thread_ts !== null || notice.shared_conversation !== null
  const operation = conversation ? 'reply' : 'notification'
  if (conversation && !notice.binding_current) {
    await finish('failed', 'Slack channel connection no longer available')
    return
  }
  let authorized
  try { authorized = await grantedSlack(notice.credential_id, notice.agent_id, notice.channel, operation) }
  catch { await finish('failed', 'Could not open the Slack credential'); return }
  if (!authorized) { await finish('failed', 'Slack grant no longer available'); return }

  let messageTs: string | undefined
  try {
    const delivery = AbortSignal.any([signal, AbortSignal.timeout(15000)])
    if (conversation) {
      const reply = [notice.output.trim(), notice.question ? questionText(notice.question) : ''].filter(Boolean).join('\n\n')
      const response = working ? 'Working…' : (notice.status === 'completed' && reply || notice.agent + ' ' + notice.status + '.')
      const thread = notice.thread_ts ?? notice.starter_ts
      const message = thread ? response
        : (notice.mcp ? 'MCP' : 'OpenBorg') + '\n' + notice.prompt + '\n\n' + notice.agent + '\n' + response
      // shortcut: Slack limits a message to 40k characters, keep overflow in the workspace.
      const text = message.length <= 38000 ? message : message.slice(0, 38000) + '\n\nContinue reading this reply in OpenBorg.'
      messageTs = await replyInSlackThread(authorized, notice.channel, thread, text, delivery)
      if (working && !messageTs) throw new Error('Slack did not confirm the starting message')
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
  await finish('sent', null, 0, messageTs)
  await auditSlack('used', notice.credential_id, notice.agent_id, notice.channel, operation)
}
