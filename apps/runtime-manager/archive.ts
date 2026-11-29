import { Readable } from 'node:stream'
import type Docker from 'dockerode'

async function* stdout(source: NodeJS.ReadableStream) {
  let pending = Buffer.alloc(0)
  for await (const data of source) {
    pending = Buffer.concat([pending, typeof data === 'string' ? Buffer.from(data) : data])
    while (pending.length >= 8) {
      const bytes = pending.readUInt32BE(4)
      if (pending.length < 8 + bytes) break
      if (pending[0] === 1 && bytes) yield pending.subarray(8, 8 + bytes)
      pending = pending.subarray(8 + bytes)
    }
  }
  if (pending.length) throw new Error('Incomplete Docker stream')
}

export function commandArchive(source: NodeJS.ReadableStream, success: () => Promise<boolean>, close: () => Promise<unknown> = async () => {}) {
  return Readable.from((async function* () {
    try {
      yield* stdout(source)
      if (!await success()) throw new Error('Archive command failed')
    } finally {
      if ('destroy' in source && typeof source.destroy === 'function') source.destroy()
      await close().catch(() => {})
    }
  })())
}

export async function databaseArchive(docker: Docker, project: string) {
  const containers = await docker.listContainers({ filters: {
    label: ['com.docker.compose.project=' + project, 'com.docker.compose.service=db'],
  } })
  if (containers.length !== 1) throw new Error('Could not locate the OpenBorg database')
  const database = await docker.getContainer(containers[0].Id).exec({
    Cmd: ['pg_dump', '-U', 'openborg', '-d', 'openborg', '-Fc'], User: 'postgres',
    AttachStdout: true, AttachStderr: true, Tty: false,
  })
  return commandArchive(await database.start({ Tty: false, hijack: true }), async () => (await database.inspect()).ExitCode === 0)
}

export async function volumeArchive(docker: Docker, image: string, volume: string) {
  const container = await docker.createContainer({
    Image: image, Entrypoint: ['tar'], Cmd: ['-czf', '-', '-C', '/export', '.'], User: '0:0',
    AttachStdout: true, AttachStderr: true, Tty: false,
    HostConfig: {
      NetworkMode: 'none', ReadonlyRootfs: true, CapDrop: ['ALL'], CapAdd: ['DAC_OVERRIDE'],
      SecurityOpt: ['no-new-privileges'], Memory: 128 * 1024 * 1024, PidsLimit: 16,
      Mounts: [{ Type: 'volume', Source: volume, Target: '/export', ReadOnly: true }],
      LogConfig: { Type: 'none', Config: {} },
    },
  })
  const remove = () => container.remove({ force: true })
  try {
    const stream = await container.attach({ stream: true, stdout: true, stderr: true })
    await container.start()
    return commandArchive(stream, async () => (await container.wait()).StatusCode === 0, remove)
  } catch (failure) {
    await remove().catch(() => {})
    throw failure
  }
}
