import { setTimeout as sleep } from 'node:timers/promises'
import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { ApiError as GeminiAPIError } from '@google/genai'
import { runGemini } from './gemini.ts'
import { runClaude } from './claude.ts'
import { runCompatible, runOpenAI, runOpenRouter, runXAI } from './openai.ts'
import { TaskAsked, TaskTurnLimit, type ToolResult } from './model-tools.ts'
import { limitMessage, stoppedNote, taskLimitDefaults, type TaskLimit } from './task-limits.ts'
import { sharedAccessSql, type SharedAccess } from './workspace-files.ts'
import { checklistItems, checklistText, type ChecklistItem } from './checklist.ts'
import { questionText, taskQuestion, type TaskQuestion } from './question.ts'
import { reserveCall } from './spending.ts'
import { estimateCallMicros, summarizeUsage } from './usage.ts'
import { providerNames, providerSettings, type Provider } from './providers.ts'
import { providerOutputFilter } from './provider-output.ts'
import { runOutputChannel, runOutputPayloads } from './run-output.ts'
import { serviceConnections, githubConnections, slackConnections, mcpConnections, useService, useSlack, useMCP } from './vault.ts'
import { githubRunTool } from './github-activity.ts'
import { isServiceKind } from './service-kinds.ts'
import { listRoutines, proposeRoutine, proposeRoutineUpdate, scheduleDue } from './automations.ts'
import { proposeSheetUpdate, proposeSlackMessage, recoverApprovals } from './write-approvals.ts'
import { deliverNotification } from './notifications.ts'
import { proposeAgentName } from './agent-name.ts'
import { db, migrate } from './db.ts'
import { teamActivity, teamRecipients, transferToAgent } from './teamwork.ts'
import { runtime, RuntimeError } from './runtime.ts'
import { managedRelay, relayFailure, relayRoute } from './managed-cloud.ts'
import { refreshDueCatalogs } from './catalog-store.ts'
import { maintainVaultAudit, vaultAuditRetentionDays } from './audit-retention.ts'
import { failureText, logChanged, logCleared, logService, systemLog } from './system-log.ts'
import { openborgVersion } from './version.ts'
import { importSlackAttachments, queueSlackRun, reactToSlackTask, slackTaskAllowed, slackThreadReactions, updateSlackRunSession } from './slack-events.ts'

type Run = {
  id: string; agent_id: string; prompt: string; provider: Provider; browser_profile: string; model: string; instructions: string
  automation_id: string | null; mcp_key_id: string | null; ready_attempts: number; current_profile: string; resolution: string
  slack_binding: string | null; slack_thread: string | null; shared_conversation: string | null; team_path: string[]; sender_name: string | null
  teamwork_allowed: boolean; team_coordinator: boolean; max_task_turns: number | null; max_task_minutes: number | null; continues: string | null
  shared_folder: SharedAccess; computer_memory_mb: number | null
}
const active = new Map<string, Promise<void>>()
const shutdown = new AbortController()
const concurrency = 2
const limitDefaults = taskLimitDefaults(process.env)
const auditRetentionDays = vaultAuditRetentionDays(process.env.OPENBORG_VAULT_AUDIT_RETENTION_DAYS)
const relay = managedRelay()
const runModel = { anthropic: runClaude, openai: runOpenAI, xai: runXAI, gemini: runGemini, openrouter: runOpenRouter, compatible: runCompatible }
const terminate = () => shutdown.abort()
logService('dispatcher', terminate)
// A part of the loop that fails is written down once, and once more when it works again. A stop ends them all and is no failure.
const watched = <T>(part: string, work: Promise<T>) => work.then(result => {
  if (logCleared(part)) systemLog('info', part + '.recovered')
  return result
}, failure => { if (!shutdown.signal.aborted && logChanged(part, 'failed')) systemLog('error', part + '.failed', { message: failureText(failure) }) })

// Tasks that wait for memory for their computer, and the last reason each was written down with. Such a task is
// tried again every half minute, and the system log gets it once for each change of what it waits for.
const memoryWaits = new Map<string, string>()
async function execute(run: Run) {
  const base = '/agents/' + run.agent_id
  const abort = new AbortController()
  // An agent's own limits replace the server defaults. Zero turns a limit off.
  const limits = { turns: run.max_task_turns ?? limitDefaults.turns, minutes: run.max_task_minutes ?? limitDefaults.minutes }
  const signal = AbortSignal.any([abort.signal, shutdown.signal, ...(limits.minutes ? [AbortSignal.timeout(limits.minutes * 60_000)] : [])])
  let limitReached: TaskLimit | undefined
  let question: TaskQuestion | undefined
  const providerKey = run.provider === 'compatible' ? 'OPENBORG_COMPATIBLE_API_KEY' : providerSettings[run.provider].requiredEnv
  const filter = providerOutputFilter(process.env[providerKey])
  let output = ''
  let saved = ''
  let streamed = 0
  let publishing = Promise.resolve()
  // Open workspaces show this text as it is written. The saved reply stays the source of truth,
  // so a notification that fails only delays its text until the next save.
  const publish = () => publishing = publishing.then(async () => {
    if (streamed === output.length) return
    const from = streamed
    streamed = output.length
    for (const payload of runOutputPayloads(run.agent_id, run.id, from, output.slice(from, streamed))) {
      await db.query('SELECT pg_notify($1, $2)', [runOutputChannel, payload])
    }
  }).catch(() => {})
  const stream = setInterval(publish, 80)
  let separateOutput = false
  let key: string | undefined
  let status = 'completed'
  let error: string | undefined
  // The computer did not fit in the memory all computers may use. The task waits for room without using up its attempts.
  let waitsForMemory = false
  const began = Date.now()
  if (!memoryWaits.has(run.id)) systemLog('info', 'task.started', {
    run: run.id, agent: run.agent_id, provider: run.provider, model: run.model, attempt: run.ready_attempts,
    source: run.automation_id ? 'automation' : run.mcp_key_id ? 'mcp' : run.slack_binding ? 'slack' : run.team_path.length ? 'agent' : 'owner',
  })
  let preparing = !!(run.automation_id || run.mcp_key_id || run.slack_binding || run.team_path.length)
  // The runtime frees a run lease that stops being renewed, so a task of any length keeps renewing its own.
  const renewal = setInterval(() => {
    if (key) void runtime(base + '/lease/' + key + '/renew', 'POST').catch(() => {})
  }, 60_000)
  const timer = setInterval(async () => {
    try {
      const snapshot = output
      const state = snapshot === saved
        ? await db.query('SELECT cancel_requested FROM runs WHERE id = $1', [run.id])
        : await db.query("UPDATE runs SET output = $2 WHERE id = $1 AND status = 'running' RETURNING cancel_requested", [run.id, snapshot])
      saved = snapshot
      if (state.rows[0]?.cancel_requested) abort.abort()
    } catch {
      abort.abort()
    }
  }, 500)
  try {
    if (run.slack_binding && !await slackTaskAllowed(run.slack_binding, run.agent_id, run.id)) {
      throw new RuntimeError(403, 'The Slack channel connection is no longer available')
    }
    if (run.team_path.length && !run.teamwork_allowed) {
      throw new RuntimeError(403, 'The owner revoked this delegation grant')
    }
    if (run.slack_binding) await updateSlackRunSession(run.id, 'processing', signal)
    signal.throwIfAborted()
    const variable = providerSettings[run.provider].requiredEnv
    const cloud = relayRoute(relay, run.agent_id, run.provider)
    if (!cloud && !process.env[variable]) throw new Error('Set ' + variable + ' in the server environment to run this model')
    if (preparing) {
      if (run.current_profile !== run.browser_profile) {
        preparing = false
        throw new RuntimeError(409, 'Select the task’s browser profile before running it')
      }
      await runtime(base + '/prepare', 'POST', { profile: run.browser_profile, resolution: run.resolution, shared: run.shared_folder, memory: run.computer_memory_mb })
      signal.throwIfAborted()
    }
    // The lease says what the computer has of the shared folder. It is less than the setting for a computer that
    // kept running while the folder was turned on, and the agent is told what is really there.
    const lease = await runtime<{ key: string; shared?: SharedAccess }>(base + '/lease', 'POST', { mode: 'run', profile: run.browser_profile, shared: run.shared_folder })
    key = lease.key
    preparing = false
    // An agent has one conversation, whoever asked and from wherever: the workspace, an MCP client, a routine, another
    // agent, or a Slack thread. A task that stopped at a limit stays in it, so a follow-up can pick it up, and a
    // continuation reads the task it continues even when newer tasks have pushed that one out.
    const history = await db.query<{ prompt: string; output: string; limit_reached: TaskLimit | null; checklist: ChecklistItem[] | null; question: TaskQuestion | null }>(`
      SELECT r.prompt, r.output, r.limit_reached, r.checklist, r.question FROM runs r
      WHERE r.agent_id=$1 AND (r.id=$3::uuid OR (r.status='completed' OR r.limit_reached IS NOT NULL) AND COALESCE(r.browser_profile,'default')=$2)
      ORDER BY r.created_at DESC LIMIT 8
    `, [run.agent_id, run.browser_profile, run.continues])
    const attachments = run.slack_thread ? await importSlackAttachments(run.id, key, signal) : ''
    const reactions = run.slack_binding && run.slack_thread ? await slackThreadReactions(run.slack_binding, run.slack_thread) : ''
    // A routine runs unattended and works alone. Every other task can use the team the owner granted this agent.
    const teamwork = !run.automation_id
    // A routine runs with nobody there, and another agent's delegated task is not the owner's to answer.
    const canAsk = !run.automation_id && !run.team_path.length
    const recipients = teamwork ? await teamRecipients(run.agent_id) : []
    await runModel[run.provider]({
      cloud, model: run.model, maxTurns: limits.turns || Infinity, instructions: run.instructions, signal, githubConnections: await githubConnections(run.agent_id),
      slackThread: !!run.slack_thread, canAsk,
      teamwork, teamCoordinator: teamwork && run.team_coordinator, teamRecipients: recipients, sharedFolder: lease.shared ?? run.shared_folder,
      slackConnections: await slackConnections(run.agent_id),
      serviceConnections: await serviceConnections(run.agent_id),
      mcpConnections: await mcpConnections(run.agent_id),
      history: [...history.rows.reverse().flatMap(record => [
        { role: 'user' as const, content: record.prompt },
        { role: 'assistant' as const, content: [
          record.output || (record.question ? '' : '(No response)'),
          record.limit_reached ? stoppedNote + (record.checklist?.length ? '\nIts checklist when it stopped:\n' + checklistText(record.checklist) : '') : '',
          // The request after a question is usually its answer, so the task that reads it needs the question too.
          record.question ? '(You ended this task by asking:)\n' + questionText(record.question) : '',
        ].filter(Boolean).join('\n\n') },
      ]), { role: 'user', content: (run.sender_name ? 'Delegated by ' + JSON.stringify(run.sender_name) + ':\n' : '') + run.prompt + attachments + (reactions ? '\n\nRecent emoji reactions from the Slack thread: ' + reactions : '') }],
      output: delta => {
        const text = filter.write(delta)
        if (!text) return
        if (separateOutput) output += '\n\n'
        output += text
        separateOutput = false
      },
      beginCall: async (round, request, maxOutput) => {
        signal.throwIfAborted()
        const reserve = estimateCallMicros(run.provider, run.model, request, maxOutput)
        if (!await reserveCall(run.id, run.agent_id, round, run.provider, run.model, reserve)) abort.abort()
        signal.throwIfAborted()
        separateOutput = !!output
      },
      reportUsage: async (round, usage) => {
        const record = summarizeUsage(run.provider, usage)
        await db.query(`
          UPDATE model_calls SET model = $3, input_tokens = $4, output_tokens = $5,
            cache_read_tokens = $6, cache_write_tokens = $7, reasoning_tokens = $8, estimated_micros = $9, rate = $10
          WHERE run_id = $1 AND round = $2 AND input_tokens IS NULL
        `, [run.id, round, filter.redact(usage.model), record.inputTokens, record.outputTokens, record.cacheRead,
          record.cacheWrite, record.reasoningTokens, record.estimatedMicros, record.rate])
      },
      tool: async (name, input) => {
        signal.throwIfAborted()
        const { rowCount } = await db.query(
          'UPDATE runs SET activity = array_append(activity, $2) WHERE id = $1 AND NOT cancel_requested', [run.id, name],
        )
        if (!rowCount) abort.abort()
        signal.throwIfAborted()
        if (teamwork && name === 'team_inbox') return { text: JSON.stringify((await teamActivity(run.agent_id, 8)).map(item => ({
          ...item, content: item.content.slice(0, 1000), output: item.output?.slice(0, 1000),
        }))) }
        if (teamwork && (name === 'message_agent' || name === 'delegate_task')) {
          return transferToAgent(run.id, run.agent_id, name === 'message_agent' ? 'message' : 'delegate', {
            recipient: input.recipient, content: typeof input.content === 'string' ? filter.redact(input.content) : input.content,
          })
        }
        if (name === 'ask_question' && canAsk) {
          const asked = taskQuestion.safeParse(input)
          if (!asked.success) return { text: 'Send one question of up to 300 characters and two to four options of up to 80 characters each.' }
          throw new TaskAsked({ question: filter.redact(asked.data.question), options: asked.data.options.map(option => filter.redact(option)) })
        }
        if (name === 'checklist') {
          const items = checklistItems.safeParse(input.items)
          if (!items.success) return { text: 'Send items as a list of up to 30 steps. Each step needs text of up to 200 characters and a status of pending, in_progress, or done.' }
          await db.query('UPDATE runs SET checklist=$2 WHERE id=$1', [run.id, JSON.stringify(items.data.map(item => ({ ...item, text: filter.redact(item.text) })))])
          return { text: 'Checklist saved.' }
        }
        if (name === 'list_routines') return listRoutines(run.agent_id, input)
        if (name === 'propose_routine' || name === 'propose_routine_update') {
          const proposal = { ...input,
            name: typeof input.name === 'string' ? filter.redact(input.name) : input.name,
            prompt: typeof input.prompt === 'string' ? filter.redact(input.prompt) : input.prompt,
          }
          return name === 'propose_routine' ? proposeRoutine(run.id, proposal) : proposeRoutineUpdate(run.id, run.agent_id, proposal)
        }
        if (name === 'propose_agent_name') return proposeAgentName(run.id, input)
        if (name === 'github') return githubRunTool(run.id, run.agent_id, input, signal)
        if (name === 'google_sheets_update') return proposeSheetUpdate(run.id, run.agent_id, input, signal)
        if (name === 'slack_react' && run.slack_thread) return reactToSlackTask(run.id, input, signal)
        if (name === 'slack_send') return proposeSlackMessage(run.id, run.agent_id, input, signal)
        if (name === 'slack_history') return useSlack(run.agent_id, input, signal)
        if (isServiceKind(name)) return useService(name, run.agent_id, input, signal)
        if (name === 'mcp_call') return useMCP(run.agent_id, input, signal)
        try {
          const result = await runtime<ToolResult>(base + '/tools/' + key, 'POST', { ...input, name })
          signal.throwIfAborted()
          return result
        } catch (failure) {
          signal.throwIfAborted()
          if (failure instanceof RuntimeError && failure.status === 400) return { text: 'Tool input was rejected' }
          throw failure
        }
      },
    })
  } catch (failure) {
    if (shutdown.signal.aborted) {
      status = 'interrupted'
      error = 'The dispatcher stopped during this task. Review the workspace before retrying.'
    } else if (abort.signal.aborted) {
      status = 'cancelled'
    } else if (failure instanceof TaskAsked) {
      question = failure.question
    } else if (preparing && !signal.aborted && failure instanceof RuntimeError && failure.status === 507) {
      status = 'queued'
      waitsForMemory = true
      error = 'Waiting for memory. ' + failure.message
    } else if (preparing && !signal.aborted && run.ready_attempts < 3 &&
        failure instanceof RuntimeError && [409, 503].includes(failure.status)) {
      status = 'queued'
      error = 'Waiting to retry computer setup'
    } else {
      status = 'failed'
      // Cancellation and shutdown were handled above, so an aborted signal here is the time limit.
      limitReached = signal.aborted ? 'minutes' : failure instanceof TaskTurnLimit ? 'turns' : undefined
      const apiFailure = failure instanceof Anthropic.APIError || failure instanceof OpenAI.APIError || failure instanceof GeminiAPIError ? failure : undefined
      const relayed = relay && relayFailure({
        unreachable: failure instanceof Anthropic.APIConnectionError || failure instanceof OpenAI.APIConnectionError
          || failure instanceof TypeError && failure.message === 'fetch failed',
        status: apiFailure?.status,
      }, providerNames[run.provider])
      error = limitReached === 'minutes' ? limitMessage('minutes', limits.minutes)
        : relayed ? relayed
        : failure instanceof Anthropic.APIError || failure instanceof OpenAI.APIError || failure instanceof GeminiAPIError ? providerNames[run.provider] + ' API request failed' + (failure.status ? ' (HTTP ' + failure.status + ')' : '')
        : failure instanceof RuntimeError || failure instanceof TaskTurnLimit ? failure.message
        : failure instanceof Error && /^(Set (ANTHROPIC|OPENAI|XAI|GEMINI|OPENROUTER|OPENBORG_COMPATIBLE)|Claude reached|(OpenAI(?:-compatible)?|xAI|Gemini|OpenRouter) (reached|did not complete))/.test(failure.message) ? failure.message
        : 'The task could not complete'
    }
  } finally {
    clearInterval(timer)
    clearInterval(stream)
    clearInterval(renewal)
    output += filter.finish()
    await publish()
    if (status === 'interrupted') await runtime(base + '/recover', 'POST', {})
    else if (key) {
      const leasePath = base + '/lease/' + key
      try {
        await runtime(leasePath, 'DELETE')
      } catch {
        await sleep(250)
        await runtime(leasePath, 'DELETE').catch(failure => systemLog('warn', 'computer.lease-kept', { agent: run.agent_id, message: failureText(failure) }))
      }
    }
    await recoverApprovals(run.id)
    if (run.slack_binding) await updateSlackRunSession(run.id, 'active', AbortSignal.timeout(4000))
    await db.query(`
      WITH final AS (UPDATE runs SET output = $2, status = CASE
        WHEN cancel_requested AND $3::text <> 'interrupted' THEN 'cancelled' ELSE $3 END,
        error = CASE WHEN cancel_requested THEN NULL ELSE $4 END,
        limit_reached = CASE WHEN cancel_requested THEN NULL ELSE $6::text END,
        question = CASE WHEN cancel_requested THEN NULL ELSE $7::jsonb END,
        finished_at = CASE WHEN $3 = 'queued' AND NOT cancel_requested THEN NULL ELSE now() END,
        available_at = CASE WHEN $3 <> 'queued' THEN available_at WHEN $8 THEN now() + interval '30 seconds'
          ELSE now() + ($5::int * interval '5 seconds') END,
        ready_attempts = ready_attempts - CASE WHEN $8 THEN 1 ELSE 0 END
      WHERE id = $1 RETURNING id, agent_id, status, automation_id, shared_conversation)
      INSERT INTO notification_outbox (run_id,credential_id,channel,state,shared_conversation)
      SELECT f.id,COALESCE(a.notification_credential,b.credential_id),COALESCE(a.notification_channel,b.channel),'pending',f.shared_conversation
      FROM final f JOIN agents g ON g.id=f.agent_id
      LEFT JOIN automations a ON a.id=f.automation_id
      LEFT JOIN slack_events e ON e.run_id=f.id
      LEFT JOIN slack_bindings b ON b.agent_id=f.agent_id AND (CASE WHEN f.shared_conversation IS NOT NULL
        THEN b.conversation_id=f.shared_conversation ELSE b.id=e.binding_id END)
      WHERE g.halt_state = 'enabled'
        AND (f.status IN ('completed','failed','cancelled') OR f.status='interrupted' AND b.id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM slack_approvals s WHERE s.run_id=f.id AND s.status='uncertain')
        AND NOT EXISTS (SELECT 1 FROM sheets_approvals w WHERE w.run_id=f.id AND w.status='uncertain')
        AND ((a.notification_credential IS NOT NULL AND a.notification_channel IS NOT NULL) OR b.id IS NOT NULL)
      ON CONFLICT DO NOTHING
    `, [run.id, output, status, error ? filter.redact(error) : null, run.ready_attempts, limitReached ?? null, question ? JSON.stringify(question) : null, waitsForMemory])
    // The reason is one of the fixed sentences above, never what a provider or a tool sent back. A task that waits for
    // memory comes back every half minute and is written down once for each change of what it waits for.
    const waited = memoryWaits.get(run.id)
    if (waitsForMemory) memoryWaits.set(run.id, error ?? '')
    else memoryWaits.delete(run.id)
    if (!waitsForMemory || waited !== error) systemLog(status === 'completed' || status === 'cancelled' ? 'info' : 'warn', 'task.ended', {
      run: run.id, agent: run.agent_id, status, seconds: Math.round((Date.now() - began) / 1000), limit: limitReached,
      reason: error && filter.redact(error), asked: !!question || undefined,
    })
  }
}

await migrate()
const lock = await db.connect()
try {
  const hold = await lock.query('SELECT pg_try_advisory_lock(4107201) AS held')
  if (!hold.rows[0].held) throw new Error('Another dispatcher is active')
  lock.on('error', terminate)
  systemLog('info', 'service.started', { version: openborgVersion })
  await recoverApprovals()
  await db.query("UPDATE notification_outbox SET state='uncertain',error='Dispatcher stopped before delivery was confirmed' WHERE state='sending'")
  const orphans = await db.query<{ agent_id: string }>("SELECT DISTINCT agent_id FROM runs WHERE status='running'")
  for (const { agent_id } of orphans.rows) {
    while (!shutdown.signal.aborted) {
      try {
        await runtime('/agents/' + agent_id + '/recover', 'POST', {})
        break
      } catch (failure) {
        if (!(failure instanceof RuntimeError) || ![409, 503].includes(failure.status)) throw failure
        await sleep(1000, undefined, { signal: shutdown.signal }).catch(() => {})
      }
    }
  }
  if (!shutdown.signal.aborted) {
    const recovered = await db.query<{ run_id: string }>(`
    WITH orphaned AS (
      SELECT r.id, r.automation_id, r.mcp_key_id, r.cancel_requested, r.ready_attempts, r.team_path,
        EXISTS (SELECT 1 FROM slack_events e WHERE e.run_id=r.id) AS slack_task,
        EXISTS (SELECT 1 FROM model_calls c WHERE c.run_id = r.id) AS model_started
      FROM runs r WHERE r.status='running' FOR UPDATE
    ), decisions AS (
      SELECT id, model_started, (automation_id IS NOT NULL OR mcp_key_id IS NOT NULL OR slack_task OR cardinality(team_path)>0) AND NOT cancel_requested AND ready_attempts < 3
        AND NOT model_started AS retry_setup FROM orphaned
    ), recovered AS (
    UPDATE runs SET status=CASE WHEN o.retry_setup THEN 'queued' WHEN cancel_requested AND NOT o.model_started
        THEN 'cancelled' ELSE 'interrupted' END,
      available_at=now(), finished_at=CASE WHEN o.retry_setup THEN NULL ELSE now() END,
      error=CASE WHEN o.retry_setup THEN 'Retrying computer setup after restart' WHEN NOT cancel_requested
        THEN 'The dispatcher stopped during this task.' END
    FROM decisions o WHERE runs.id=o.id RETURNING runs.id,runs.agent_id,runs.status,runs.shared_conversation
    ), notices AS (
      INSERT INTO notification_outbox (run_id,credential_id,channel,state,shared_conversation)
      SELECT r.id,b.credential_id,b.channel,'pending',r.shared_conversation
      FROM recovered r JOIN agents a ON a.id=r.agent_id
      LEFT JOIN slack_events e ON e.run_id=r.id
      JOIN slack_bindings b ON b.agent_id=r.agent_id AND (CASE WHEN r.shared_conversation IS NOT NULL
        THEN b.conversation_id=r.shared_conversation ELSE b.id=e.binding_id END)
      WHERE a.halt_state='enabled' AND r.status IN ('cancelled','interrupted')
      ON CONFLICT DO NOTHING
    )
    SELECT r.id AS run_id FROM recovered r JOIN slack_events e ON e.run_id=r.id
    `)
    await Promise.all(recovered.rows.map(({ run_id }) => updateSlackRunSession(run_id, 'active', shutdown.signal)))
  }
  const auditExpiration = auditRetentionDays && maintainVaultAudit(auditRetentionDays, shutdown.signal)
  let notification: Promise<unknown> | undefined
  let catalogRefresh: Promise<void> | undefined
  let catalogStartup = true
  let nextScheduleCheck = 0
  while (!shutdown.signal.aborted) {
    try {
      if (Date.now() >= nextScheduleCheck) {
        nextScheduleCheck = Date.now() + 1000
        if (!catalogRefresh) {
          catalogRefresh = watched('model-catalog', refreshDueCatalogs(shutdown.signal, catalogStartup))
            .finally(() => { catalogRefresh = undefined })
          catalogStartup = false
        }
        if (!notification) notification = watched('notifications', deliverNotification(shutdown.signal))
          .finally(() => { notification = undefined })
        await watched('schedules', scheduleDue())
        await watched('slack-queue', queueSlackRun())
      }
      while (active.size < concurrency && !shutdown.signal.aborted) {
        const next = await db.query<Run>(`
          WITH next AS (
            SELECT r.id FROM runs r JOIN agents g ON g.id = r.agent_id
            WHERE r.status = 'queued' AND r.available_at <= now() AND g.halt_state = 'enabled' AND NOT g.work_paused
            ORDER BY r.available_at, r.created_at FOR UPDATE OF r,g SKIP LOCKED LIMIT 1
          ), claimed AS (
            UPDATE runs SET status = 'running', ready_attempts = ready_attempts + 1, error = NULL FROM next WHERE runs.id = next.id RETURNING runs.*
          ), conversation_notice AS (
            INSERT INTO notification_outbox (run_id,credential_id,channel,state,shared_conversation)
            SELECT c.id,b.credential_id,b.channel,'pending',c.shared_conversation
            FROM claimed c JOIN slack_bindings b ON b.agent_id=c.agent_id AND b.conversation_id=c.shared_conversation
            WHERE NOT EXISTS (SELECT 1 FROM slack_events e WHERE e.run_id=c.id)
            ON CONFLICT DO NOTHING
          )
          SELECT claimed.id, claimed.agent_id, claimed.prompt, COALESCE(claimed.provider, agents.provider) AS provider,
            COALESCE(claimed.model, agents.model) AS model,
            COALESCE(claimed.browser_profile, agents.browser_profile) AS browser_profile, agents.instructions,
            claimed.automation_id, claimed.mcp_key_id, claimed.ready_attempts, agents.browser_profile AS current_profile, agents.resolution,
            agents.max_task_turns, agents.max_task_minutes, ${sharedAccessSql} AS shared_folder, agents.computer_memory_mb, claimed.continues,
            e.binding_id AS slack_binding,e.thread_ts AS slack_thread,claimed.shared_conversation,
            claimed.team_path, sender.name AS sender_name, COALESCE(g.delegate,false) AS teamwork_allowed,
            EXISTS (SELECT 1 FROM teamwork_coordinator WHERE agent_id=claimed.agent_id) AS team_coordinator
          FROM claimed JOIN agents ON agents.id = claimed.agent_id
          LEFT JOIN slack_events e ON e.run_id=claimed.id
          LEFT JOIN teamwork_activity t ON t.child_run=claimed.id
          LEFT JOIN agents sender ON sender.id=t.sender
          LEFT JOIN teamwork_grants g ON g.sender=t.sender AND g.recipient=claimed.agent_id
        `)
        const run = next.rows[0]
        if (!run) break
        active.set(run.id, execute(run).catch(failure => {
          systemLog('error', 'task.not-saved', { run: run.id, agent: run.agent_id, message: failureText(failure) })
          terminate()
          process.exitCode = 1
        }).finally(() => active.delete(run.id)))
      }
      if (logCleared('task-queue')) systemLog('info', 'task-queue.recovered')
    } catch (failure) {
      if (!shutdown.signal.aborted && logChanged('task-queue', 'failed')) systemLog('error', 'task-queue.failed', { message: failureText(failure) })
    }
    await sleep(400, undefined, { signal: shutdown.signal }).catch(() => {})
  }
  await Promise.allSettled([...active.values(), notification, catalogRefresh, auditExpiration])
} finally {
  lock.release()
  await db.end()
}
