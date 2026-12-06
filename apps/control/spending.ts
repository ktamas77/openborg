import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { db } from './db.ts'
import { RuntimeError } from './runtime.ts'

const durations = ['day', 'week', 'month'] as const
const cents = z.number().int().min(0).max(100_000_000).nullable()
const input = z.object({ agent: z.uuid().nullable(), day: cents, week: cents, month: cents })

type Window = {
  period: typeof durations[number]; agent: string | null; cap: number | null
  reserved: number; recorded: number; unknown: number; reset: Date
}

async function transaction<T>(action: (client: PoolClient) => Promise<T>) {
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(4107202)')
    const value = await action(client)
    await client.query('COMMIT')
    return value
  } catch (failure) {
    await client.query('ROLLBACK')
    throw failure
  } finally { client.release() }
}

async function windows(client: Pick<PoolClient, 'query'>, agent: string | null, enforcement: boolean) {
  return (await client.query<Window>(`
    WITH configuration AS (
      SELECT period,agent_id,cap_micros FROM spending_limits
      WHERE $2 AND (agent_id IS NULL OR agent_id=$1)
      UNION ALL
      SELECT p.period,$1,l.cap_micros FROM unnest($3::text[]) p(period)
      LEFT JOIN spending_limits l ON l.period=p.period AND l.agent_id IS NOT DISTINCT FROM $1
      WHERE NOT $2
    ), periods AS (
      SELECT *,date_trunc(period,now() AT TIME ZONE 'UTC') AS starts FROM configuration
    )
    SELECT period,agent_id AS agent,cap_micros::float8 AS cap,totals.*,
      (starts + ('1 ' || period)::interval) AT TIME ZONE 'UTC' AS reset
    FROM periods p
    CROSS JOIN LATERAL (
      SELECT COALESCE(sum(c.estimated_micros),0)::float8 AS recorded,
        COALESCE(sum(c.reserved_micros) FILTER (WHERE c.estimated_micros IS NULL),0)::float8 AS reserved,
        count(*) FILTER (WHERE c.estimated_micros IS NULL AND c.reserved_micros IS NULL)::int AS unknown
      FROM model_calls c LEFT JOIN runs r ON r.id=c.run_id
      WHERE c.created_at >= (p.starts AT TIME ZONE 'UTC') AND (p.agent_id IS NULL OR r.agent_id=p.agent_id)
    ) totals
    ORDER BY array_position($3::text[],period)
  `, [agent, enforcement, durations])).rows
}

export function reserveCall(run: string, agent: string, round: number, provider: string, model: string, reserve: number | null) {
  return transaction(async client => {
    for (const limit of await windows(client, agent, true)) {
      const label = (limit.agent ? 'Agent' : 'Installation') + ' ' + { day: 'daily', week: 'weekly', month: 'monthly' }[limit.period] + ' budget'
      if (reserve === null) throw new RuntimeError(409, label + ' needs a model with a known estimate before calling the provider')
      if (limit.unknown) throw new RuntimeError(409, label + ' contains model usage with unknown cost')
      if (limit.cap !== null && limit.recorded + limit.reserved + reserve > limit.cap) {
        throw new RuntimeError(409, label + ' cannot cover this call. Resets ' + limit.reset.toISOString())
      }
    }
    const result = await client.query(`
      INSERT INTO model_calls (run_id,round,provider,model,reserved_micros)
      SELECT id,$2,$3,$4,$5 FROM runs WHERE id=$1 AND NOT cancel_requested
    `, [run, round, provider, model, reserve])
    return !!result.rowCount
  })
}

export function spendingRoutes(app: FastifyInstance) {
  app.get('/api/billing/limits', async request => {
    const { agent } = z.object({ agent: z.uuid().optional() }).parse(request.query)
    const [agents, limits] = await Promise.all([
      db.query('SELECT id,name FROM agents ORDER BY name,id'),
      windows(db, agent ?? null, false),
    ])
    if (agent && !agents.rows.some(item => item.id === agent)) throw new RuntimeError(404, 'Agent not found')
    return {
      agents: agents.rows,
      limits: limits.map(item => ({
        ...item,
        remaining: item.cap === null || item.unknown ? null : Math.max(0, item.cap - item.recorded - item.reserved),
      })),
    }
  })
  app.post('/api/billing/limits', async request => {
    const { agent, ...limits } = input.parse(request.body)
    return transaction(async client => {
      if (agent && !(await client.query('SELECT id FROM agents WHERE id=$1', [agent])).rowCount) throw new RuntimeError(404, 'Agent not found')
      for (const period of durations) {
        const cap = limits[period]
        if (cap === null) await client.query('DELETE FROM spending_limits WHERE agent_id IS NOT DISTINCT FROM $1 AND period=$2', [agent, period])
        else await client.query(`
          INSERT INTO spending_limits (agent_id,period,cap_micros) VALUES ($1,$2,$3)
          ON CONFLICT (agent_id,period) DO UPDATE SET cap_micros=EXCLUDED.cap_micros
        `, [agent, period, cap * 10000])
      }
      return { saved: true }
    })
  })
}
