import { setTimeout as sleep } from 'node:timers/promises'
import { db } from './db.ts'
import { failureText, logChanged, logCleared, systemLog } from './system-log.ts'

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
  while (!signal.aborted) {
    const delay = await db.query(`
      DELETE FROM vault_audit WHERE id IN (
        SELECT id FROM vault_audit WHERE created_at < now() - ($1::integer * interval '1 day')
        ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED
      )
    `, [days, batch]).then(({ rowCount }) => {
      logCleared('vault-audit')
      return rowCount === batch ? 1000 : 86400000
    }).catch(failure => {
      if (logChanged('vault-audit', 'failed')) systemLog('error', 'vault-audit.expiration-failed', { message: failureText(failure) })
      return 60000
    })
    await sleep(delay, undefined, { signal, ref: false }).catch(() => {})
  }
}
