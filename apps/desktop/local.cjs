'use strict'

const { execFile } = require('node:child_process')
const { existsSync, readFileSync, renameSync, statSync, writeFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { delimiter, isAbsolute, join } = require('node:path')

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

// What went wrong, from what Docker printed. Compose prints its progress first ("Container … Starting") and the error last.
function dockerSaid(stderr) {
  return String(stderr).split('\n').map(line => line.trim()).filter(Boolean).at(-1)
}

const notFound = 'Docker was not found on this computer.'
// What to tell the owner when Docker cannot run a local OpenBorg, from Docker's own error.
const dockerAdvice = {
  missing: 'Docker is not installed on this computer. To run OpenBorg here, install Docker Desktop or OrbStack.',
  stopped: 'Docker is not running. Start Docker Desktop or OrbStack, then connect.',
}
function dockerProblem(message) {
  if (message === notFound) return 'missing'
  // Older and newer Docker CLIs on macOS and Linux, and Docker Desktop's named pipe on Windows.
  if (/Cannot connect to the Docker daemon|failed to connect to the docker API|daemon is running|error during connect|docker_engine|dockerDesktopLinuxEngine/i.test(message)) return 'stopped'
  return undefined
}
// Whether Docker answers: running, stopped (installed but its engine does not answer), or missing.
async function dockerState(run = docker) {
  try {
    await run(['info', '--format', '{{.ServerVersion}}'], 8_000)
    return 'running'
  } catch (error) {
    return dockerProblem(error.message) ?? 'stopped'
  }
}

function docker(args, timeout = 20_000) {
  const command = dockerCommand()
  if (!command) return Promise.reject(new Error(notFound))
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, windowsHide: true, maxBuffer: 8 << 20 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout)
      const said = dockerSaid(stderr)
      reject(new Error(said ? 'Docker says: ' + said : 'Docker did not answer.'))
    })
  })
}

// The Compose project whose OpenBorg web service is published on this port of this computer, from `docker inspect`.
function localProject(containers, port) {
  return localContainer(containers, port)?.Config.Labels['com.docker.compose.project']
}

function localContainer(containers, port) {
  for (const container of Array.isArray(containers) ? containers : []) {
    const project = container?.Config?.Labels?.['com.docker.compose.project']
    const published = container?.HostConfig?.PortBindings?.['4080/tcp']
    if (typeof project === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(project)
        && Array.isArray(published) && published.some(binding => binding?.HostPort === port)) return container
  }
  return undefined
}

// The folder and Compose files the installation was made with, as Compose recorded them on its containers, when they
// are still on this computer.
function composeFiles(container, exists = existsSync) {
  const labels = container?.Config?.Labels ?? {}
  const folder = labels['com.docker.compose.project.working_dir']
  const files = String(labels['com.docker.compose.project.config_files'] ?? '').split(',').filter(Boolean)
  const usable = path => typeof path === 'string' && isAbsolute(path) && !path.startsWith('-') && exists(path)
  return usable(folder) && files.length && files.every(usable) ? { folder, files } : undefined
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
// When a network the containers use was deleted, starting them cannot work, and Compose makes them again from the
// installation's own files, as docker compose up -d does. Their volumes, and so all data, stay.
async function startLocal(port, run = docker, exists = existsSync) {
  try {
    const ids = (await run(['ps', '-aq', '--filter', 'label=com.docker.compose.service=api'])).split(/\s+/).filter(Boolean)
    const container = ids.length ? localContainer(JSON.parse(await run(['inspect', ...ids])), port) : undefined
    const project = container?.Config.Labels['com.docker.compose.project']
    if (!project) return 'Docker has no OpenBorg installed on port ' + port + '. Run docker compose up -d in your OpenBorg folder.'
    const services = coreServices(await run(['ps', '-a', '--filter', 'label=com.docker.compose.project=' + project,
      '--format', '{{.Label "com.docker.compose.service"}}\t{{.Label "org.openborg.agent"}}']))
    try {
      await run(['compose', '-p', project, 'start', ...services], 120_000)
    } catch (error) {
      if (!/network .*not found/i.test(error.message)) throw error
      const install = composeFiles(container, exists)
      if (!install) return error.message.replace(/\.?$/, '.') + ' Run docker compose up -d in your OpenBorg folder.'
      await run(['compose', '-p', project, '--project-directory', install.folder, ...install.files.flatMap(file => ['-f', file]),
        'up', '-d', '--no-build', '--force-recreate', ...services], 300_000)
    }
    return undefined
  } catch (error) {
    return dockerAdvice[dockerProblem(error.message)] ?? error.message
  }
}

// The owner password of the installation published on this port, from the .env file in the folder Compose recorded
// on its containers. Resolves to nothing when there is no such installation or file.
async function localPassword(port, run = docker, read = path => readFileSync(path, 'utf8')) {
  try {
    const ids = (await run(['ps', '-aq', '--filter', 'label=com.docker.compose.service=api'])).split(/\s+/).filter(Boolean)
    const container = ids.length ? localContainer(JSON.parse(await run(['inspect', ...ids])), port) : undefined
    const folder = container?.Config.Labels['com.docker.compose.project.working_dir']
    // A running container holds the port, so the password can only go to that installation.
    if (container?.State?.Running !== true || typeof folder !== 'string' || !isAbsolute(folder)) return undefined
    const line = read(join(folder, '.env')).split(/\r?\n/).findLast(entry => /^\s*OPENBORG_PASSWORD\s*=/.test(entry))
    const password = line?.replace(/^\s*OPENBORG_PASSWORD\s*=\s*/, '').trim().replace(/^(['"])(.*)\1$/, '$2')
    return password ? { folder, password } : undefined
  } catch {
    return undefined
  }
}

// The running installation published on this port: its Compose project, folder and files.
async function localInstall(port, run = docker, exists = existsSync) {
  try {
    const ids = (await run(['ps', '-aq', '--filter', 'label=com.docker.compose.service=api'])).split(/\s+/).filter(Boolean)
    const container = ids.length ? localContainer(JSON.parse(await run(['inspect', ...ids])), port) : undefined
    const install = container?.State?.Running === true ? composeFiles(container, exists) : undefined
    return install && { project: container.Config.Labels['com.docker.compose.project'], ...install }
  } catch {
    return undefined
  }
}

// Recreates the API and dispatcher of an installation so that they read its changed .env file. Data stays.
function applyEnv({ project, folder, files }, run = docker) {
  return run(['compose', '-p', project, '--project-directory', folder, ...files.flatMap(file => ['-f', file]),
    'up', '-d', '--no-build', 'api', 'dispatcher'], 300_000)
}

// The address of Docker's default bridge on this computer, which host-gateway names inside containers.
async function dockerBridge(run = docker) {
  try {
    const address = (await run(['network', 'inspect', 'bridge', '--format', '{{range .IPAM.Config}}{{.Gateway}} {{end}}'])).trim().split(/\s+/)
      .find(entry => /^(\d{1,3})(\.\d{1,3}){3}$/.test(entry) && entry !== '0.0.0.0')
    return address
  } catch {
    return undefined
  }
}

// Writes the .env file in one step, with the permissions it had.
function writeEnv(file, text) {
  const next = file + '.openborg-desktop'
  writeFileSync(next, text, { mode: statSync(file).mode & 0o777 })
  renameSync(next, file)
}

// Writes an installation's new .env and restarts its API and dispatcher with it. If Docker cannot, the old file comes
// back and the installation keeps working as it was.
async function changeEnv(install, before, after, { write = writeEnv, apply = applyEnv } = {}) {
  const file = join(install.folder, '.env')
  write(file, after)
  try {
    await apply(install)
  } catch (error) {
    write(file, before)
    await apply(install).catch(() => {})
    throw new Error('Docker could not restart OpenBorg, so its .env file is as it was. ' + error.message)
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

module.exports = { dockerAdvice, dockerState, answering, applyEnv, changeEnv, dockerBridge, writeEnv, localInstall, composeFiles, coreServices, dockerCommand, dockerSaid, localPassword, localProject, startLocal }
