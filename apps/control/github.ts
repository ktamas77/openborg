import { createPrivateKey, sign } from 'node:crypto'
import { z } from 'zod'
import { externalSecret, resolveExternalSecret } from './secret-source.ts'

const endpoint = 'https://api.github.com'
const repository = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/)
  .refine(value => !['.', '..'].includes(value.split('/')[1])).transform(value => value.toLowerCase())
export const githubApp = z.object({
  clientId: z.string().trim().regex(/^[0-9A-Za-z_-]{1,100}$/),
  installationId: z.string().trim().regex(/^[1-9][0-9]{0,18}$/),
  privateKey: z.string().trim().min(150).max(12000),
  repositories: z.array(repository).min(1).max(30).transform(values => [...new Set(values)]),
})
export type GitHubApp = z.infer<typeof githubApp>
export const githubConnection = githubApp.omit({ privateKey: true }).and(z.union([
  z.object({ privateKey: githubApp.shape.privateKey, doppler: z.undefined().optional(), openbao: z.undefined().optional() }),
  externalSecret.and(z.object({ privateKey: z.undefined().optional() })),
]))

export async function resolvedGitHubApp(connection: z.infer<typeof githubConnection>, signal: AbortSignal) {
  const privateKey = await resolveExternalSecret(connection, signal) ?? connection.privateKey
  return githubApp.parse({ ...connection, privateKey })
}
const githubTarget = { connection: z.uuid(), repository }
const pullNumber = z.number().int().positive().max(2147483647)
export const githubRequest = z.discriminatedUnion('operation', [
  z.object({ ...githubTarget, operation: z.enum(['repository', 'issues', 'pull_requests']) }),
  z.object({ ...githubTarget, operation: z.literal('track_pull_request'), number: pullNumber }),
])
export const pullSummary = z.object({
  number: pullNumber, title: z.string().max(500), status: z.enum(['open', 'closed', 'merged']),
})
export type GitHubRequest = z.infer<typeof githubRequest>

export function validateGitHubKey(pem: string) {
  const key = createPrivateKey(pem)
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new Error('Enter a GitHub App RSA private key')
  }
  return key
}

export async function githubRead(app: GitHubApp, request: GitHubRequest, signal: AbortSignal, send = fetch) {
  if (!app.repositories.includes(request.repository)) throw new Error('Repository outside the connection grant')
  const [owner, repo] = request.repository.split('/')
  const now = Math.floor(Date.now() / 1000)
  const json = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const claims = json({ alg: 'RS256', typ: 'JWT' }) + '.' + json({ iat: now - 60, exp: now + 480, iss: app.clientId })
  const jwt = claims + '.' + sign('RSA-SHA256', Buffer.from(claims), validateGitHubKey(app.privateKey)).toString('base64url')
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'OpenBorg' }
  const permissions = request.operation === 'issues' ? { issues: 'read' }
    : request.operation === 'pull_requests' || request.operation === 'track_pull_request' ? { pull_requests: 'read' } : { metadata: 'read' }
  const access = await send(endpoint + '/app/installations/' + app.installationId + '/access_tokens', {
    method: 'POST', headers: { ...headers, authorization: 'Bearer ' + jwt, 'content-type': 'application/json' },
    body: JSON.stringify({ repositories: [repo], permissions }), redirect: 'error', signal,
  })
  if (!access.ok) throw new Error('GitHub refused the installation token (HTTP ' + access.status + ')')
  const { token } = z.object({ token: z.string().min(1).max(500) }).parse(await access.json())
  const path = '/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo)
  const suffix = request.operation === 'issues' ? '/issues?state=open&per_page=15'
    : request.operation === 'pull_requests' ? '/pulls?state=open&per_page=15'
      : request.operation === 'track_pull_request' ? '/pulls/' + request.number : ''
  const result = await send(endpoint + path + suffix, {
    headers: { ...headers, authorization: 'Bearer ' + token }, redirect: 'error', signal,
  })
  if (!result.ok) throw new Error('GitHub could not read the repository (HTTP ' + result.status + ')')
  const value = await result.json()
  if (request.operation === 'repository') {
    const fields = z.object({
      full_name: z.string(), description: z.string().nullable(), html_url: z.string(), default_branch: z.string(), private: z.boolean(),
    }).parse(value)
    return JSON.stringify(fields)
  }
  if (request.operation === 'track_pull_request') {
    const pull = z.object({
      number: pullNumber, title: z.string().max(500), state: z.enum(['open', 'closed']), merged: z.boolean(),
    }).parse(value)
    if (pull.number !== request.number) throw new Error('GitHub returned a different pull request')
    return JSON.stringify({ number: pull.number, title: pull.title.replaceAll(token, '[redacted]'), status: pull.merged ? 'merged' : pull.state })
  }
  const rows = z.array(z.object({
    number: z.number(), title: z.string().max(500), html_url: z.string(), updated_at: z.string(),
    pull_request: z.unknown().optional(),
  })).max(15).parse(value)
  return JSON.stringify(rows
    .filter(row => request.operation !== 'issues' || row.pull_request === undefined)
    .map(({ number, title, html_url, updated_at }) => ({ number, title, html_url, updated_at })))
}
