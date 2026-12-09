import { constants } from 'node:fs'
import { open, opendir, link, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'

const maxBytes = 4 * 1024 * 1024
const filename = /^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,127}$/
// The folder is the agent's own workspace, or the folder that the owner shares between agent computers.
const [operation, name, folder = '/workspace'] = process.argv.slice(2)

try {
  if (folder !== '/workspace' && folder !== '/shared') throw new Error('invalid folder')
  if (operation === 'list') {
    const files = []
    for await (const item of await opendir(folder)) {
      if (item.isFile() && filename.test(item.name)) files.push(item.name)
      if (files.length === 100) break
    }
    process.stdout.write(JSON.stringify(files.sort()))
  } else {
    if (!name || !filename.test(name)) throw new Error('invalid filename')
    const path = folder + '/' + name
    if (operation === 'read') {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = await file.stat()
        if (!stat.isFile()) throw new Error('not a regular file')
        if (stat.size > maxBytes) { process.exitCode = 3 }
        else if (stat.size > 0) await pipeline(file.createReadStream({ end: maxBytes, autoClose: false }), process.stdout)
      } finally { await file.close() }
    } else if (operation === 'write') {
      const temporary = folder + '/.openborg-upload-' + randomUUID()
      const file = await open(temporary, 'wx', 0o600)
      try {
        let received = 0
        for await (const chunk of process.stdin) {
          received += chunk.length
          if (received > maxBytes) throw new Error('file too large')
          await file.writeFile(chunk)
        }
        await file.chmod(0o660)
        await file.close()
        await link(temporary, path)
      } finally {
        await file.close().catch(() => {})
        await unlink(temporary).catch(() => {})
      }
    } else {
      throw new Error('invalid operation')
    }
  }
} catch (error) {
  process.exitCode = error.code === 'EEXIST' ? 4
    : ['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code) ? 2 : 1
}
