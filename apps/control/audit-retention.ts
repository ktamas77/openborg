import { setTimeout as sleep } from 'node:timers/promises'
import { db } from './db.ts'

export function vaultAuditRetentionDays(value?: string) {
  if (!value) return undefined
  const days = Number(value)
  if (!/^\d+$/.test(value) || days < 1 || days > 36500) {
    throw new Error('Set OPENBORG_VAULT_AUDIT_RETENTION_DAYS to a whole number from 1 to 36500, or leave it empty')
  }
  return days
}

export async function maintainVaultAudit(days: number, signal: AbortSignal) {
  const batch = 1000
  const retry = 60000
  while (!signal.aborted) {
    const delay = await db.query(`
      DELETE FROM vault_audit WHERE id IN (
        SELECT id FROM vault_audit WHERE created_at < now() - ($1::integer * interval '1 day')
        ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED
      )
    `, [days, batch]).then(({ rowCount }) => rowCount === batch ? retry : 86400000).catch(() => {
      console.error('Vault audit expiration unavailable')
      return retry
    })
    await sleep(delay, undefined, { signal, ref: false }).catch(() => {})
  }
}
