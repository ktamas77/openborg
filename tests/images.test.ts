import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const run = (command: string, ...args: string[]) => spawnSync(command, args, { encoding: 'utf8' })

test('the image settings generator writes the settings a checkout install writes, with fresh secrets', () => {
  const generate = () => run(process.execPath, 'apps/control/new-env.ts').stdout
  const settings = generate().trim().split('\n').map(line => line.split('='))
  const checkout = [...readFileSync('infrastructure/deployment/local-env.sh', 'utf8').matchAll(/([A-Z_]+)=(?:%s)?\\n/g)].map(match => match[1])
  assert.deepEqual(settings.map(([name]) => name), checkout)
  const secrets = settings.filter(([name]) => !name.endsWith('_API_KEY'))
  assert.equal(secrets.length, 5)
  for (const [name, value] of secrets) assert.match(value, /^[0-9a-f]{36,}$/, name)
  assert.notEqual(generate(), generate())
})

test('the release compose file runs one version of the published images and builds nothing', t => {
  if (run('docker', 'compose', 'version').status !== 0) return t.skip('Docker Compose is not installed')
  const script = 'infrastructure/deployment/release-compose.sh'
  const compose = run('bash', script, '1.2.3')
  assert.equal(compose.status, 0, compose.stderr)
  const images = [...compose.stdout.matchAll(/^\s+image: (\S+)$/gm)].map(match => match[1].replace(/@sha256:.*/, ''))
  assert.deepEqual([...new Set(images)].sort(), ['ktamas77/openborg-agent:1.2.3', 'ktamas77/openborg:1.2.3', 'postgres:18-alpine'])
  assert.match(compose.stdout, /AGENT_IMAGE[:=] ?ktamas77\/openborg-agent:1\.2\.3$/m)
  assert.doesNotMatch(compose.stdout, /build:|OPENBORG_VERSION|:local/)
  // Volumes and networks must follow the project name, or two installations would share one database.
  assert.doesNotMatch(compose.stdout, /^\s+name: /m)
  const resolved = spawnSync('docker', ['compose', '-p', 'second', '-f', '-', 'config', '--no-interpolate'], { input: compose.stdout, encoding: 'utf8' })
  assert.match(resolved.stdout, /^    name: second_postgres$/m, resolved.stderr)
  // Secrets stay references to .env.
  assert.match(compose.stdout, /OPENBORG_PASSWORD: \$\{OPENBORG_PASSWORD:\?/)
  for (const version of ['latest', '1.2', '1.2.3; rm -rf /']) assert.notEqual(run('bash', script, version).status, 0)
})
