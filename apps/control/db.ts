import pg from 'pg'
import { providerIds } from './providers.ts'

export const db = new pg.Pool({ connectionString: process.env.DATABASE_URL })
db.on('error', () => console.error('Database connection lost'))

// Advance this version when the schema DDL changes.
const schemaVersion = 10

export async function migrate() {
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(4107200)')
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY)')
    const applied = await client.query('SELECT version FROM schema_migrations WHERE version=$1', [schemaVersion])
    if (!applied.rowCount) {
      await client.query(`
      CREATE TABLE IF NOT EXISTS agents (
        id uuid PRIMARY KEY, name text NOT NULL, instructions text NOT NULL,
        model text NOT NULL, resolution text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'anthropic';
      ALTER TABLE agents ADD COLUMN IF NOT EXISTS halt_state text NOT NULL DEFAULT 'enabled'
        CHECK (halt_state IN ('enabled','stopping','halted'));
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
      CREATE TABLE IF NOT EXISTS slack_events (
        event_id text PRIMARY KEY, binding_id uuid NOT NULL, thread_ts text NOT NULL, user_id text NOT NULL,
        prompt text NOT NULL, run_id uuid UNIQUE REFERENCES runs(id), created_at timestamptz NOT NULL DEFAULT now()
      );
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
      `)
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
