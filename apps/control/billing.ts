import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { db } from './db.ts'
import { spendingRoutes } from './spending.ts'
import { providerIds } from './providers.ts'

export function billing(app: FastifyInstance) {
  spendingRoutes(app)
  app.get('/api/billing', async request => {
    const filters = z.object({
      days: z.enum(['7', '30', '90', 'all']).default('30'),
      provider: z.enum(providerIds).optional(),
      model: z.string().trim().max(100).optional(),
    }).parse(request.query)
    const params = [filters.days === 'all' ? null : Number(filters.days), filters.provider ?? null, filters.model || null]
    const scope = `
      FROM model_calls AS c LEFT JOIN runs AS r ON r.id = c.run_id LEFT JOIN agents AS a ON a.id = r.agent_id
      WHERE ($1::int IS NULL OR c.created_at >= now() - $1 * interval '1 day')
        AND ($2::text IS NULL OR c.provider = $2) AND ($3::text IS NULL OR c.model = $3)
    `
    const sums = `
      count(*)::int AS "calls",
      COALESCE(sum(c.input_tokens), 0)::float8 AS "inputTokens",
      COALESCE(sum(c.output_tokens), 0)::float8 AS "outputTokens",
      COALESCE(sum(c.cache_read_tokens), 0)::float8 AS "cacheRead",
      COALESCE(sum(c.cache_write_tokens), 0)::float8 AS "cacheWrite",
      COALESCE(sum(c.reasoning_tokens), 0)::float8 AS "reasoningTokens",
      sum(c.estimated_micros)::float8 AS "estimatedMicros",
      (count(*) FILTER (WHERE c.input_tokens IS NULL))::int AS "unreported",
      (count(*) FILTER (WHERE c.input_tokens IS NOT NULL AND c.estimated_micros IS NULL))::int AS "unpriced"
    `
    const [aggregate, recent] = await Promise.all([
      db.query(`
        SELECT a.id, CASE WHEN GROUPING(a.id)=0 THEN COALESCE(a.name, 'Deleted agents') END AS name, ${sums} ${scope}
        GROUP BY GROUPING SETS ((a.id, a.name), ()) ORDER BY GROUPING(a.id) DESC, a.name
      `, params),
      db.query(`
        SELECT c.run_id AS id, COALESCE(a.name, 'Deleted agent') AS name, c.provider, c.model, min(c.created_at) AS "firstCallAt",
          max(c.created_at) AS "lastCallAt", ${sums} ${scope}
        GROUP BY c.run_id, a.name, c.provider, c.model ORDER BY max(c.created_at) DESC LIMIT 50
      `, params),
    ])
    return { total: aggregate.rows[0], agents: aggregate.rows.slice(1), runs: recent.rows }
  })
}
