import { readFileSync } from 'node:fs'

// The running release. /health reports it so hosts such as OpenBorg Cloud can show what each machine runs.
export const openborgVersion: string = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version
