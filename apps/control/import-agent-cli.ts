import { text } from 'node:stream/consumers'
import { z } from 'zod'
import { db, migrate } from './db.ts'
import { providerIds } from './providers.ts'

const body = z.object({
  format: z.literal(1),
  agent: z.object({ id: z.uuid(), provider: z.enum(providerIds) }).passthrough(),
  profiles: z.array(z.unknown()),
  automations: z.array(z.unknown()),
  runs: z.array(z.unknown()),
  automation_occurrences: z.array(z.unknown()),
  model_calls: z.array(z.unknown()),
  spending_limits: z.array(z.unknown()).default([]),
  slack_events: z.array(z.unknown()).default([]),
})

async function restore() {
  const id = z.uuid().parse(process.argv[2])
  const data = body.parse(JSON.parse(await text(process.stdin)))
  if (data.agent.id !== id) throw new Error('Agent archive belongs to a different agent')
  await migrate()
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    // The agent comes back with what the owner chose for it in the shared folder, so that a restore does not widen
    // an agent the owner had narrowed. An archive from before the folder has no choice, and gets what a new agent
    // gets: it may read and change the folder. The memory chosen for its computer comes back with it too.
    await client.query(`
      INSERT INTO agents (id,name,instructions,model,resolution,created_at,provider,browser_profile,max_task_turns,max_task_minutes,shared_folder,computer_memory_mb,work_paused)
      SELECT id,name,instructions,model,resolution,created_at,provider,browser_profile,max_task_turns,max_task_minutes,COALESCE(shared_folder,'write'),computer_memory_mb,true
      FROM jsonb_populate_record(NULL::agents,$1)
    `, [JSON.stringify(data.agent)])
    await client.query(`
      INSERT INTO browser_profiles (id,agent_id,name,created_at)
      SELECT id,agent_id,name,created_at FROM jsonb_populate_recordset(NULL::browser_profiles,$2) WHERE agent_id=$1
    `, [id, JSON.stringify(data.profiles)])
    await client.query(`
      INSERT INTO automations (id,agent_id,name,browser_profile,prompt,kind,cron,timezone,next_run_at,paused,condition,created_at,revision)
      SELECT id,agent_id,name,browser_profile,prompt,kind,cron,timezone,next_run_at,true,condition,created_at,revision
      FROM jsonb_populate_recordset(NULL::automations,$2) WHERE agent_id=$1
    `, [id, JSON.stringify(data.automations)])
    await client.query(`
      INSERT INTO runs (id,agent_id,prompt,output,activity,status,cancel_requested,error,created_at,finished_at,
        provider,model,browser_profile,automation_id,available_at,ready_attempts,reviewed_at)
      SELECT v.id,v.agent_id,v.prompt,v.output,v.activity,
        CASE WHEN v.status IN ('queued','running') THEN 'interrupted' ELSE v.status END,v.cancel_requested,v.error,
        v.created_at,v.finished_at,v.provider,v.model,v.browser_profile,a.id,v.available_at,v.ready_attempts,v.reviewed_at
      FROM jsonb_populate_recordset(NULL::runs,$2) v LEFT JOIN automations a ON a.id=v.automation_id AND a.agent_id=$1
      WHERE v.agent_id=$1
    `, [id, JSON.stringify(data.runs)])
    await client.query(`
      INSERT INTO automation_occurrences
      SELECT v.* FROM jsonb_populate_recordset(NULL::automation_occurrences,$2) v
      JOIN automations a ON a.id=v.automation_id AND a.agent_id=$1
    `, [id, JSON.stringify(data.automation_occurrences)])
    await client.query(`
      INSERT INTO model_calls SELECT v.* FROM jsonb_populate_recordset(NULL::model_calls,$2) v
      JOIN runs r ON r.id=v.run_id AND r.agent_id=$1
      ON CONFLICT (run_id,round) DO NOTHING
    `, [id, JSON.stringify(data.model_calls)])
    await client.query(`
      INSERT INTO spending_limits (agent_id,period,cap_micros)
      SELECT agent_id,period,cap_micros FROM jsonb_populate_recordset(NULL::spending_limits,$2) WHERE agent_id=$1
    `, [id, JSON.stringify(data.spending_limits)])
    await client.query(`
      INSERT INTO slack_events (event_id,binding_id,thread_ts,user_id,prompt,run_id,created_at)
      SELECT v.event_id,v.binding_id,v.thread_ts,v.user_id,v.prompt,v.run_id,v.created_at
      FROM jsonb_populate_recordset(NULL::slack_events,$2) v JOIN runs r ON r.id=v.run_id AND r.agent_id=$1
    `, [id, JSON.stringify(data.slack_events)])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}

try { await restore() }
catch (error) {
  console.error('Agent restore failed. Check the archive version and whether that agent already exists.')
  if ((error as { code?: string }).code) console.error('Database error code:', (error as { code: string }).code)
  process.exitCode = 1
} finally {
  await db.end()
}
