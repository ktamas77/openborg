import { createHash } from 'node:crypto'
import pg, { type PoolClient } from 'pg'
import { providerIds } from './providers.ts'
import { failureText, systemLog } from './system-log.ts'

// PostgreSQL's JIT compiled the conversation query on every call. That took about 700 ms for a query that runs in under 1 ms.
export const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: '-c jit=off' })
db.on('error', failure => systemLog('error', 'database.connection-lost', { message: failureText(failure) }))

export async function transaction<T>(action: (client: PoolClient) => Promise<T>) {
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    const result = await action(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

const schema = `
      CREATE TABLE IF NOT EXISTS agents (
        id uuid PRIMARY KEY, name text NOT NULL, instructions text NOT NULL,
        model text NOT NULL, resolution text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'anthropic';
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS halt_state text NOT NULL DEFAULT 'enabled'
        CHECK (halt_state IN ('enabled','stopping','halted'));
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS work_paused boolean NOT NULL DEFAULT false;
      -- Whether the owner left the agent's computer on. With OPENBORG_COMPUTERS_ON it starts again with OpenBorg.
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS computer_on boolean NOT NULL DEFAULT true;
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS browser_profile text NOT NULL DEFAULT 'default';
      CREATE TABLE IF NOT EXISTS browser_profiles (
        id uuid PRIMARY KEY, agent_id uuid NOT NULL REFERENCES agents(id), name text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS browser_profiles_agent_name ON browser_profiles (agent_id, lower(name));
      CREATE TABLE IF NOT EXISTS automations (
        id uuid PRIMARY KEY, name text NOT NULL, agent_id uuid NOT NULL REFERENCES agents(id),
        browser_profile text NOT NULL, prompt text NOT NULL, kind text NOT NULL CHECK (kind IN ('cron','once','webhook')),
        cron text, timezone text NOT NULL, next_run_at timestamptz, paused boolean NOT NULL DEFAULT false,
        condition text NOT NULL CHECK (condition IN ('always','previous_completed')), webhook_hash text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE automations ADD COLUMN IF NOT EXISTS revision int NOT NULL DEFAULT 1;
      CREATE INDEX IF NOT EXISTS automations_due ON automations (next_run_at) WHERE NOT paused;
      CREATE TABLE IF NOT EXISTS mcp_access_keys (
        id uuid PRIMARY KEY, name text NOT NULL, digest text NOT NULL UNIQUE, agents uuid[],
        scopes text[] NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz
      );
      CREATE TABLE IF NOT EXISTS mcp_agent_templates (
        id uuid PRIMARY KEY, name text NOT NULL, model text NOT NULL, provider text NOT NULL,
        instructions text NOT NULL, resolution text NOT NULL, revoked_at timestamptz
      );
      ALTER TABLE mcp_access_keys ADD COLUMN IF NOT EXISTS templates uuid[] NOT NULL DEFAULT '{}';
      CREATE TABLE IF NOT EXISTS mcp_agent_requests (
        key_id uuid NOT NULL REFERENCES mcp_access_keys(id), request_id uuid NOT NULL,
        template_id uuid NOT NULL REFERENCES mcp_agent_templates(id), agent_id uuid NOT NULL REFERENCES agents(id),
        requested_name text NOT NULL, PRIMARY KEY (key_id,request_id)
      );
      CREATE TABLE IF NOT EXISTS runs (
        id uuid PRIMARY KEY, agent_id uuid NOT NULL REFERENCES agents(id), prompt text NOT NULL,
        output text NOT NULL DEFAULT '', activity text[] NOT NULL DEFAULT '{}',
        status text NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled','interrupted')),
        cancel_requested boolean NOT NULL DEFAULT false, error text,
        created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
      );
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS provider text;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS model text;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS browser_profile text;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS automation_id uuid REFERENCES automations(id);
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS available_at timestamptz NOT NULL DEFAULT now();
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS ready_attempts int NOT NULL DEFAULT 0;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS routine_proposal jsonb;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS mcp_key_id uuid REFERENCES mcp_access_keys(id);
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS mcp_request_id uuid;
      CREATE UNIQUE INDEX IF NOT EXISTS runs_mcp_request ON runs (mcp_key_id,mcp_request_id) WHERE mcp_key_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS agent_sections (
        id uuid PRIMARY KEY, name text NOT NULL, position bigint GENERATED BY DEFAULT AS IDENTITY
      );
      CREATE UNIQUE INDEX IF NOT EXISTS agent_sections_name ON agent_sections (lower(name));
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS section_id uuid REFERENCES agent_sections(id);
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS team_path uuid[] NOT NULL DEFAULT '{}';
      -- Task limits: NULL uses the server default and 0 turns the limit off.
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS max_task_turns int CHECK (max_task_turns BETWEEN 0 AND 1000);
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS max_task_minutes int CHECK (max_task_minutes BETWEEN 0 AND 1440);
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS shared_folder text NOT NULL DEFAULT 'write' CHECK (shared_folder IN ('off','read','write'));
      -- A new agent may read and change the shared folder. Until 1.23.0 it could only read it. The agents that exist
      -- keep their setting, because a stored 'read' may be the owner's choice.
      ALTER TABLE agents ALTER COLUMN shared_folder SET DEFAULT 'write';
      -- Each agent reads and changes the shared folder unless the owner makes it read-only or takes it away. Above is each agent's own
      -- setting, and this is the owner's switch for all agents. No row means on.
      CREATE TABLE IF NOT EXISTS shared_folder (singleton boolean PRIMARY KEY CHECK (singleton), enabled boolean NOT NULL);
      -- The megabytes of memory the owner chose for this agent's computer. NULL is what every computer gets.
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS computer_memory_mb int CHECK (computer_memory_mb BETWEEN 1024 AND 262144);
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS limit_reached text CHECK (limit_reached IN ('turns','minutes'));
      -- The stopped task a continuation picks up. Not a foreign key, so runs import and delete in any order.
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS continues uuid;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS checklist jsonb;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS question jsonb;
      CREATE TABLE IF NOT EXISTS teamwork_coordinator (
        singleton boolean PRIMARY KEY CHECK (singleton), agent_id uuid REFERENCES agents(id)
      );
      CREATE TABLE IF NOT EXISTS teamwork_grants (
        sender uuid NOT NULL REFERENCES agents(id), recipient uuid NOT NULL REFERENCES agents(id),
        message boolean NOT NULL, delegate boolean NOT NULL,
        PRIMARY KEY (sender,recipient), CHECK (sender<>recipient)
      );
      CREATE TABLE IF NOT EXISTS teamwork_activity (
        id uuid PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('message','delegate')),
        source_run uuid NOT NULL REFERENCES runs(id), sender uuid NOT NULL REFERENCES agents(id),
        recipient uuid NOT NULL REFERENCES agents(id), content text NOT NULL,
        child_run uuid UNIQUE REFERENCES runs(id), created_at timestamptz NOT NULL DEFAULT now(),
        CHECK ((kind='delegate') = (child_run IS NOT NULL)), CHECK (sender<>recipient)
      );
      CREATE INDEX IF NOT EXISTS teamwork_activity_source ON teamwork_activity (source_run,kind);
      CREATE INDEX IF NOT EXISTS teamwork_activity_sender ON teamwork_activity (sender,created_at DESC);
      CREATE INDEX IF NOT EXISTS teamwork_activity_recipient ON teamwork_activity (recipient,created_at DESC);
      CREATE TABLE IF NOT EXISTS agent_rename_proposals (
        run_id uuid PRIMARY KEY REFERENCES runs(id), original text NOT NULL, name text NOT NULL,
        status text NOT NULL CHECK (status IN ('pending','allowed','denied'))
      );
      CREATE TABLE IF NOT EXISTS automation_occurrences (
        automation_id uuid NOT NULL REFERENCES automations(id), trigger_key text NOT NULL,
        source text NOT NULL, scheduled_for timestamptz NOT NULL,
        run_id uuid REFERENCES runs(id), reason text, created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (automation_id, trigger_key)
      );
      CREATE INDEX IF NOT EXISTS automation_occurrences_recent ON automation_occurrences (created_at DESC);
      CREATE INDEX IF NOT EXISTS runs_automation_history ON runs (automation_id, created_at DESC) WHERE automation_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS model_calls (
        run_id uuid NOT NULL REFERENCES runs(id), round int NOT NULL,
        provider text NOT NULL, model text NOT NULL,
        input_tokens bigint, output_tokens bigint, cache_read_tokens bigint, cache_write_tokens bigint,
        reasoning_tokens bigint, estimated_micros bigint, rate jsonb,
        created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (run_id, round)
      );
      ALTER TABLE model_calls ADD COLUMN IF NOT EXISTS reserved_micros bigint;
      CREATE TABLE IF NOT EXISTS spending_limits (
        agent_id uuid REFERENCES agents(id), period text NOT NULL CHECK (period IN ('day','week','month')),
        cap_micros bigint NOT NULL CHECK (cap_micros >= 0),
        UNIQUE NULLS NOT DISTINCT (agent_id,period)
      );
      CREATE INDEX IF NOT EXISTS model_calls_created_at ON model_calls (created_at);
      CREATE INDEX IF NOT EXISTS runs_agent_history ON runs (agent_id, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS runs_agent_active ON runs (agent_id) WHERE status IN ('queued','running');
      CREATE TABLE IF NOT EXISTS vault_credentials (
        id uuid PRIMARY KEY, name text NOT NULL, kind text NOT NULL, sealed bytea NOT NULL,
        metadata jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz
      );
      CREATE TABLE IF NOT EXISTS vault_grants (
        credential_id uuid REFERENCES vault_credentials(id), agent_id uuid REFERENCES agents(id),
        PRIMARY KEY (credential_id, agent_id)
      );
      CREATE TABLE IF NOT EXISTS agent_pull_requests (
        id uuid PRIMARY KEY, agent_id uuid NOT NULL REFERENCES agents(id),
        run_id uuid NOT NULL REFERENCES runs(id), credential_id uuid NOT NULL REFERENCES vault_credentials(id),
        repository text NOT NULL, number int NOT NULL, title text NOT NULL,
        status text NOT NULL CHECK (status IN ('open','closed','merged')),
        reported_at timestamptz NOT NULL DEFAULT now(), checked_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (agent_id,repository,number)
      );
      CREATE TABLE IF NOT EXISTS slack_workspaces (
        id uuid PRIMARY KEY, name text NOT NULL, team_id text NOT NULL UNIQUE,
        credential_id uuid NOT NULL UNIQUE REFERENCES vault_credentials(id), signing_secret bytea NOT NULL
      );
      CREATE TABLE IF NOT EXISTS slack_bindings (
        agent_id uuid PRIMARY KEY REFERENCES agents(id), id uuid NOT NULL UNIQUE,
        credential_id uuid NOT NULL REFERENCES vault_credentials(id),
        team_id text NOT NULL, channel text NOT NULL, allowed_users text[] NOT NULL,
        UNIQUE (team_id, channel)
      );
      ALTER TABLE slack_bindings ADD COLUMN IF NOT EXISTS conversation_id uuid;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS shared_conversation uuid;
      CREATE TABLE IF NOT EXISTS slack_events (
        event_id text PRIMARY KEY, binding_id uuid NOT NULL, thread_ts text NOT NULL, user_id text NOT NULL,
        prompt text NOT NULL, run_id uuid UNIQUE REFERENCES runs(id), created_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE slack_events ADD COLUMN IF NOT EXISTS shared_conversation uuid;
      ALTER TABLE slack_events ADD COLUMN IF NOT EXISTS file_ids text[] NOT NULL DEFAULT '{}';
      ALTER TABLE slack_events ADD COLUMN IF NOT EXISTS message_ts text;
      ALTER TABLE slack_events ADD COLUMN IF NOT EXISTS reply_ts text;
      ALTER TABLE slack_events ADD COLUMN IF NOT EXISTS reacted_with text;
      CREATE TABLE IF NOT EXISTS slack_file_shares (
        run_id uuid NOT NULL REFERENCES runs(id), filename text NOT NULL, digest text NOT NULL,
        status text NOT NULL CHECK (status IN ('sending','sent','failed','uncertain')),
        PRIMARY KEY (run_id,filename,digest)
      );
      CREATE TABLE IF NOT EXISTS slack_reactions (
        event_id text NOT NULL REFERENCES slack_events(event_id), target_ts text NOT NULL, user_id text NOT NULL,
        emoji text NOT NULL, occurred numeric NOT NULL, active boolean NOT NULL,
        PRIMARY KEY (event_id,target_ts,user_id,emoji)
      );
      CREATE INDEX IF NOT EXISTS slack_events_pending ON slack_events (binding_id, created_at) WHERE run_id IS NULL;
      CREATE TABLE IF NOT EXISTS vault_audit (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, action text NOT NULL,
        credential_id uuid NOT NULL REFERENCES vault_credentials(id), agent_id uuid REFERENCES agents(id),
        detail text, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS slack_approvals (
        run_id uuid PRIMARY KEY REFERENCES runs(id), credential_id uuid NOT NULL REFERENCES vault_credentials(id),
        channel text NOT NULL, message text NOT NULL, expires_at timestamptz NOT NULL,
        status text NOT NULL CHECK (status IN ('pending','allowed','denied','expired','sending','sent','failed','uncertain'))
      );
      CREATE TABLE IF NOT EXISTS sheets_approvals (
        run_id uuid PRIMARY KEY REFERENCES runs(id), credential_id uuid NOT NULL REFERENCES vault_credentials(id),
        resource text NOT NULL, cells jsonb NOT NULL, expires_at timestamptz NOT NULL,
        status text NOT NULL CHECK (status IN ('pending','allowed','denied','expired','sending','sent','failed','uncertain'))
      );
      ALTER TABLE automations ADD COLUMN IF NOT EXISTS notification_credential uuid REFERENCES vault_credentials(id);
      ALTER TABLE automations ADD COLUMN IF NOT EXISTS notification_channel text;
      CREATE TABLE IF NOT EXISTS notification_outbox (
        run_id uuid PRIMARY KEY REFERENCES runs(id), credential_id uuid NOT NULL REFERENCES vault_credentials(id),
        channel text NOT NULL, state text NOT NULL CHECK (state IN ('pending','sending','sent','failed','uncertain')),
        attempts int NOT NULL DEFAULT 0, available_at timestamptz NOT NULL DEFAULT now(), error text
      );
      ALTER TABLE notification_outbox ADD COLUMN IF NOT EXISTS shared_conversation uuid;
      ALTER TABLE notification_outbox ADD COLUMN IF NOT EXISTS starter_ts text;
      ALTER TABLE notification_outbox ADD COLUMN IF NOT EXISTS conversation_finished boolean NOT NULL DEFAULT false;
      CREATE INDEX IF NOT EXISTS notification_outbox_pending ON notification_outbox (available_at) WHERE state = 'pending';
      CREATE OR REPLACE VIEW run_reviews AS
        SELECT r.id, r.agent_id, r.automation_id, r.created_at,
          CASE WHEN s.status = 'uncertain' THEN 'slack_message'
            WHEN w.status = 'uncertain' THEN 'sheet_write'
            WHEN n.state = 'uncertain' THEN 'slack_notification' ELSE 'interrupted' END AS reason
        FROM runs r
        LEFT JOIN slack_approvals s ON s.run_id = r.id
        LEFT JOIN sheets_approvals w ON w.run_id = r.id
        LEFT JOIN notification_outbox n ON n.run_id = r.id
        WHERE r.reviewed_at IS NULL AND r.status NOT IN ('queued','running') AND (
          s.status = 'uncertain' OR w.status = 'uncertain' OR n.state = 'uncertain' OR (
            r.status = 'interrupted' AND EXISTS (SELECT 1 FROM model_calls m WHERE m.run_id = r.id)
          )
        );
      ALTER TABLE agents DROP CONSTRAINT IF EXISTS agents_halt_state_check;
      ALTER TABLE agents ADD CONSTRAINT agents_halt_state_check CHECK (halt_state IN ('enabled','stopping','halted','deleting'));
      ALTER TABLE mcp_agent_requests ALTER COLUMN agent_id DROP NOT NULL;
      -- Accounting and credential audit records outlive the agent and its conversation.
      ALTER TABLE model_calls DROP CONSTRAINT IF EXISTS model_calls_run_id_fkey;
      ALTER TABLE vault_audit DROP CONSTRAINT IF EXISTS vault_audit_agent_id_fkey;
      CREATE TABLE IF NOT EXISTS owner_sessions (
        token_hash text PRIMARY KEY, expires_at timestamptz NOT NULL
      );
      CREATE TABLE IF NOT EXISTS google_oauth_attempts (
        state_hash text PRIMARY KEY, guard_hash text NOT NULL, session_hash text NOT NULL,
        verifier text NOT NULL, kind text NOT NULL, name text NOT NULL, resources text[] NOT NULL,
        expires_at timestamptz NOT NULL
      );
      ALTER TABLE google_oauth_attempts ADD COLUMN IF NOT EXISTS allow_writes boolean NOT NULL DEFAULT false;
      CREATE TABLE IF NOT EXISTS provider_model_catalogs (
        provider text PRIMARY KEY,
        models jsonb NOT NULL DEFAULT '[]',
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ready','unavailable','unconfigured')),
        checked_at timestamptz, requested_at timestamptz
      );
      CREATE TABLE IF NOT EXISTS owner_passkeys (
        id text PRIMARY KEY, public_key bytea NOT NULL, counter bigint NOT NULL,
        transports text[] NOT NULL, label text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS passkey_challenges (
        id uuid PRIMARY KEY, guard text NOT NULL, challenge text NOT NULL, expires_at timestamptz NOT NULL
      );
      -- After how many minutes without use OpenBorg stops an agent's computer, for all agents. 0 keeps computers on.
      -- No row means the standard 30 minutes.
      CREATE TABLE IF NOT EXISTS computer_idle_stop (
        singleton boolean PRIMARY KEY CHECK (singleton), minutes int NOT NULL CHECK (minutes = 0 OR minutes BETWEEN 5 AND 1440)
      );
`

// The version is derived from the DDL, so any change to it runs it again on a database that applied an earlier one.
// Every statement must stay idempotent. Through 1.17.0 the version was a hand-kept number, and 1.10.0 added columns under 15.
export const schemaVersion = createHash('sha256').update(schema).digest().readUInt32BE(0) & 0x7fffffff

export async function migrate() {
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(4107200)')
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY)')
    const applied = await client.query('SELECT version FROM schema_migrations WHERE version=$1', [schemaVersion])
    if (!applied.rowCount) {
      await client.query(schema)
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [schemaVersion])
    }
    const providers = providerIds.map(provider => `'${provider}'`).join(', ')
    await client.query('INSERT INTO provider_model_catalogs (provider) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING', [providerIds])
    for (const table of ['agents', 'runs', 'model_calls']) {
      const constraint = table + '_provider_check'
      const existing = await client.query<{ definition: string }>(
        'SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass',
        [constraint, table],
      )
      if (providerIds.every(provider => existing.rows[0]?.definition.includes(`'${provider}'`))) continue
      await client.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${constraint},
        ADD CONSTRAINT ${constraint} CHECK (provider IN (${providers}))`)
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}
