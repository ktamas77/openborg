import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { db } from './db.ts'
import { RuntimeError } from './runtime.ts'
import { slackConnection, slackTeam } from './slack.ts'
import { seal, unseal, vaultKey } from './vault-crypto.ts'

const key = vaultKey()
const credentials = "kind='slack_bot' AND revoked_at IS NULL"

export function slackWorkspaceRoutes(app: FastifyInstance) {
  app.get('/api/settings/slack', async () => {
    const workspaces = await db.query(`
      SELECT w.id,w.name,w.team_id,w.credential_id,c.revoked_at IS NULL AS available
      FROM slack_workspaces w JOIN vault_credentials c ON c.id=w.credential_id ORDER BY w.name
    `)
    const eligible = await db.query(`SELECT id,name FROM vault_credentials WHERE ${credentials} ORDER BY name`)
    return { workspaces: workspaces.rows, credentials: eligible.rows, enabled: !!key }
  })

  app.post('/api/settings/slack', async (request, reply) => {
    if (!key) throw new RuntimeError(503, 'Enable the encrypted vault before connecting a Slack workspace')
    const input = z.object({
      name: z.string().trim().min(1).max(80),
      credential: z.uuid(),
      secret: z.string().trim().min(24).max(256),
    }).parse(request.body)
    const { rows: [record] } = await db.query<{ sealed: Buffer }>(
      `SELECT sealed FROM vault_credentials WHERE id=$1 AND ${credentials}`, [input.credential],
    )
    if (!record) throw new RuntimeError(404, 'Slack bot credential not found')
    let team
    try {
      const connection = slackConnection.parse(JSON.parse(unseal(key, input.credential, 'slack_bot', record.sealed)))
      team = await slackTeam(connection, AbortSignal.timeout(12000))
    } catch { throw new RuntimeError(422, 'Could not verify the Slack workspace for this bot token') }
    const id = randomUUID()
    try {
      await db.query('INSERT INTO slack_workspaces (id,name,team_id,credential_id,signing_secret) VALUES ($1,$2,$3,$4,$5)',
        [id, input.name, team, input.credential, seal(key, id, 'slack_signing_secret', input.secret)])
    } catch (failure) {
      if ((failure as { code?: string }).code === '23505') throw new RuntimeError(409, 'This Slack workspace is already connected')
      throw failure
    }
    return reply.code(201).send({ id, team_id: team })
  })

  app.post<{ Params: { id: string } }>('/api/settings/slack/:id/disconnect', async (request, reply) => {
    const id = z.uuid().parse(request.params.id)
    await db.query(`
      WITH workspace AS (DELETE FROM slack_workspaces WHERE id=$1 RETURNING team_id,credential_id)
      DELETE FROM slack_bindings b USING workspace w WHERE b.team_id=w.team_id AND b.credential_id=w.credential_id
    `, [id])
    return reply.code(204).send()
  })
}

export async function slackWorkspaceSigningKey(id: string) {
  if (!key || !z.uuid().safeParse(id).success) return
  const { rows: [workspace] } = await db.query<{ team_id: string; credential_id: string; signing_secret: Buffer }>(`
    SELECT w.team_id,w.credential_id,w.signing_secret
    FROM slack_workspaces w JOIN vault_credentials c ON c.id=w.credential_id AND c.revoked_at IS NULL
    WHERE w.id=$1
  `, [id])
  if (!workspace) return
  return { ...workspace, signing_secret: unseal(key, id, 'slack_signing_secret', workspace.signing_secret) }
}
