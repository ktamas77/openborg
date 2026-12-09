'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { join } = require('node:path')
const { answering, coreServices, dockerCommand, localProject, startLocal } = require('./local.cjs')

const container = (project, port, service = 'api') => ({
  Config: { Labels: { 'com.docker.compose.project': project, 'com.docker.compose.service': service } },
  HostConfig: { PortBindings: port ? { '4080/tcp': [{ HostIp: '127.0.0.1', HostPort: port }] } : {} },
})
const installed = [container('openborg-demo', '4090'), container('openborg', '4080'), container('other', undefined)]

test('desktop finds the Docker command outside the PATH a desktop app gets', () => {
  const homebrew = join('/opt/homebrew/bin', 'docker')
  assert.equal(dockerCommand({ PATH: '/usr/sbin' }, 'darwin', path => path === homebrew), homebrew)
  assert.equal(dockerCommand({ PATH: '/custom' }, 'linux', path => path === join('/custom', 'docker')), join('/custom', 'docker'))
  assert.equal(dockerCommand({}, 'linux', () => false), undefined)
})

test('desktop picks the installation published on the port it was asked to open', () => {
  assert.equal(localProject(installed, '4080'), 'openborg')
  assert.equal(localProject(installed, '4090'), 'openborg-demo')
  assert.equal(localProject(installed, '4100'), undefined)
  // A project name that Compose would not accept never reaches the command line.
  assert.equal(localProject([container('--file=/etc/passwd', '4080')], '4080'), undefined)
  for (const junk of [undefined, null, 'text', [null, {}, { Config: {} }]]) assert.equal(localProject(junk, '4080'), undefined)
})

// What Docker lists for an installation: its services, and two agent computers that carry the project's labels.
const listed = 'api\t\ndb\t\nruntime\t\ndispatcher\t\negress\t\nagent-image\t\nagent-image\t4d276a19\nagent-image\t66f6c85f\n'

test('desktop leaves agent computers stopped when it starts an installation', () => {
  assert.deepEqual(coreServices(listed), ['api', 'db', 'dispatcher', 'egress', 'runtime'])
  // Before any agent has a computer, the image service is one more service that runs once and exits.
  assert.deepEqual(coreServices('api\t\nagent-image\t\n'), ['agent-image', 'api'])
  assert.deepEqual(coreServices('--volumes\t\n\n api \t\n'), ['api'])
})

test('desktop starts the stopped installation and nothing else', async () => {
  const calls = []
  const run = async args => {
    calls.push(args)
    if (args[0] === 'ps') return args[1] === '-aq' ? 'aaa\nbbb\nccc\n' : listed
    if (args[0] === 'inspect') return JSON.stringify(installed)
    return ''
  }
  assert.equal(await startLocal('4080', run), undefined)
  assert.deepEqual(calls, [
    ['ps', '-aq', '--filter', 'label=com.docker.compose.service=api'],
    ['inspect', 'aaa', 'bbb', 'ccc'],
    ['ps', '-a', '--filter', 'label=com.docker.compose.project=openborg', '--format', '{{.Label "com.docker.compose.service"}}\t{{.Label "org.openborg.agent"}}'],
    ['compose', '-p', 'openborg', 'start', 'api', 'db', 'dispatcher', 'egress', 'runtime'],
  ])
})

test('desktop waits for the started server to answer', async () => {
  let calls = 0
  const request = async address => {
    assert.equal(address, 'http://localhost:4080/health')
    if (++calls < 3) throw new Error('refused')
    return { ok: true }
  }
  assert.equal(await answering('http://localhost:4080', 5, request), undefined)
  assert.equal(calls, 3)
  assert.match(await answering('http://localhost:4080', 1, async () => ({ ok: false })), /not answering yet/)
})

test('desktop says why it could not start a local installation', async () => {
  const none = await startLocal('4080', async args => args[0] === 'ps' ? '' : assert.fail('Nothing to inspect or start'))
  assert.match(none, /^Docker has no OpenBorg installed on port 4080\. /)
  const other = await startLocal('4100', async args => args[0] === 'ps' ? 'aaa\n' : args[0] === 'inspect' ? JSON.stringify(installed) : assert.fail('Nothing to start'))
  assert.match(other, /^Docker has no OpenBorg installed on port 4100\. /)
  const stopped = await startLocal('4080', async () => { throw new Error('Docker says: Cannot connect to the Docker daemon.') })
  assert.equal(stopped, 'Docker says: Cannot connect to the Docker daemon.')
})
