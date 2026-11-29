import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { serviceKinds } from './service-kinds.ts'

const format = 1
const cipherName = 'aes-256-gcm'
export const credentialKinds = [
  'github_app', 'slack_bot', ...serviceKinds, 'mcp', 'api_key', 'website_login', 'ssh_key', 'oauth', 'environment', 'secure_note',
] as const
export type CredentialKind = typeof credentialKinds[number]
type SealedKind = CredentialKind | 'slack_signing_secret'

export function vaultKey(config = process.env.OPENBORG_VAULT_KEY) {
  if (!config) return undefined
  if (!/^[0-9a-f]{64}$/i.test(config)) throw new Error('OPENBORG_VAULT_KEY must contain 32 random bytes encoded as hex')
  return Buffer.from(config, 'hex')
}

const binding = (id: string, kind: SealedKind) => Buffer.from('openborg/vault/' + format + '/' + id + '/' + kind)

export function seal(key: Buffer, id: string, kind: SealedKind, value: string) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv(cipherName, key, nonce, { authTagLength: 16 })
  cipher.setAAD(binding(id, kind))
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return Buffer.concat([Buffer.from([format]), nonce, cipher.getAuthTag(), encrypted])
}

export function unseal(key: Buffer, id: string, kind: SealedKind, value: Buffer) {
  if (value[0] !== format || value.length < 29) throw new Error('Unsupported vault ciphertext')
  const cipher = createDecipheriv(cipherName, key, value.subarray(1, 13), { authTagLength: 16 })
  cipher.setAAD(binding(id, kind))
  cipher.setAuthTag(value.subarray(13, 29))
  return Buffer.concat([cipher.update(value.subarray(29)), cipher.final()]).toString('utf8')
}
