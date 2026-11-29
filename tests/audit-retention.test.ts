import assert from 'node:assert/strict'
import { test } from 'node:test'
import { vaultAuditRetentionDays } from '../apps/control/audit-retention.ts'

test('Vault audit expiration is opt-in and validates the configured number of days', () => {
  assert.equal(vaultAuditRetentionDays(), undefined)
  assert.equal(vaultAuditRetentionDays(''), undefined)
  assert.equal(vaultAuditRetentionDays('30'), 30)
  for (const days of ['0', '-1', '1.5', 'Infinity', '36501']) {
    assert.throws(() => vaultAuditRetentionDays(days), /OPENBORG_VAULT_AUDIT_RETENTION_DAYS/)
  }
})
