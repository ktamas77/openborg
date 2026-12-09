'use strict'

const { execFile } = require('node:child_process')
const { existsSync } = require('node:fs')
const { homedir } = require('node:os')
const { delimiter, join } = require('node:path')

// A desktop app does not get the shell's PATH, so also look where Docker installs its command.
function dockerCommand(env = process.env, platform = process.platform, exists = existsSync) {
  const name = platform === 'win32' ? 'docker.exe' : 'docker'
  const folders = [
    ...(env.PATH || '').split(delimiter),
    '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', join(homedir(), '.docker', 'bin'), join(homedir(), '.orbstack', 'bin'),
    'C:\\Program Files\\Docker\\Docker\\resources\\bin',
  ]
  return folders.filter(Boolean).map(folder => join(folder, name)).find(path => exists(path))
}

function docker(args, timeout = 20_000) {
  const command = dockerCommand()
  if (!command) return Promise.reject(new Error('Docker was not found on this computer.'))
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, windowsHide: true, maxBuffer: 8 << 20 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout)
      const said = String(stderr).split('\n').map(line => line.trim()).find(Boolean)
      reject(new Error(said ? 'Docker says: ' + said : 'Docker did not answer.'))
    })
  })
}

// The Compose project whose OpenBorg web service is published on this port of this computer, from `docker inspect`.
function localProject(containers, port) {
  for (const container of Array.isArray(containers) ? containers : []) {
    const project = container?.Config?.Labels?.['com.docker.compose.project']
    const published = container?.HostConfig?.PortBindings?.['4080/tcp']
    if (typeof project === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(project)
        && Array.isArray(published) && published.some(binding => binding?.HostPort === port)) return project
  }
  return undefined
}

// The services of an installation to start, from lines of "service<TAB>agent". Agent computers carry the project's
// labels too, and they stay as the owner left them: OpenBorg starts one when its agent has work.
function coreServices(listed) {
  const rows = listed.split('\n').map(line => line.trim().split('\t')).filter(([service]) => /^[a-z0-9][a-z0-9_.-]*$/.test(service ?? ''))
  const computers = new Set(rows.filter(([, agent]) => agent).map(([service]) => service))
  return [...new Set(rows.map(([service]) => service))].filter(service => !computers.has(service)).sort()
}

// Starts an OpenBorg that Docker Compose installed on this computer and that is stopped. It starts the containers
// that exist and changes nothing else. Resolves to a sentence saying why it could not, or to nothing once started.
async function startLocal(port, run = docker) {
  try {
    const ids = (await run(['ps', '-aq', '--filter', 'label=com.docker.compose.service=api'])).split(/\s+/).filter(Boolean)
    const project = ids.length ? localProject(JSON.parse(await run(['inspect', ...ids])), port) : undefined
    if (!project) return 'Docker has no OpenBorg installed on port ' + port + '. Run docker compose up -d in your OpenBorg folder.'
    const services = coreServices(await run(['ps', '-a', '--filter', 'label=com.docker.compose.project=' + project,
      '--format', '{{.Label "com.docker.compose.service"}}\t{{.Label "org.openborg.agent"}}']))
    await run(['compose', '-p', project, 'start', ...services], 120_000)
    return undefined
  } catch (error) {
    return error.message
  }
}

// Waits for the server that was just started to answer. Resolves to a sentence if it does not.
async function answering(origin, seconds = 90, request = fetch) {
  for (let second = 0; second < seconds; second++) {
    try {
      if ((await request(origin + '/health', { signal: AbortSignal.timeout(2000) })).ok) return undefined
    } catch {
      // Not up yet.
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  return 'Docker started OpenBorg, but it is not answering yet. Connect again in a moment.'
}

module.exports = { answering, coreServices, dockerCommand, localProject, startLocal }
