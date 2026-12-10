import { z } from 'zod'
import type { Provider } from './providers.ts'

// OpenBorg Cloud runs this project on machines it provisions. It keeps provider keys itself:
// the dispatcher sends model calls through its relay, and the owner picks a shared key per agent.
// The OpenBorg desktop app does the same for an OpenBorg in Docker on its own computer.
// Without these settings OpenBorg uses its own provider keys and none of this code runs.
export type ManagedRoute = { base: string; key: string }
type Environment = Record<string, string | undefined>

// The Docker host is where the desktop app listens for the containers. The traffic stays on this computer.
const local = new Set(['localhost', '127.0.0.1', '[::1]', 'host.docker.internal'])

function endpoint(env: Environment, urlName: string, tokenName: string): ManagedRoute | undefined {
  const url = env[urlName]?.trim()
  const key = env[tokenName]?.trim()
  if (!url && !key) return
  if (!url || !key) throw new Error('Set both ' + urlName + ' and ' + tokenName + ', or neither')
  const parsed = URL.parse(url)
  if (!parsed || !(parsed.protocol === 'https:' || parsed.protocol === 'http:' && local.has(parsed.hostname)) ||
      parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Set ' + urlName + ' to an HTTPS URL without credentials or a query')
  }
  return { base: parsed.href.replace(/\/+$/, ''), key }
}

export const managedRelay = (env: Environment = process.env) => endpoint(env, 'OPENBORG_CLOUD_RELAY', 'OPENBORG_RELAY_TOKEN')
export const managedSettings = (env: Environment = process.env) => endpoint(env, 'OPENBORG_CLOUD_SETTINGS', 'OPENBORG_SETTINGS_TOKEN')
// Who keeps the keys, for the owner to read: OpenBorg Cloud, or the desktop app on this computer.
export const keyManager = (env: Environment = process.env) => env.OPENBORG_KEY_MANAGER === 'desktop' ? 'desktop' : 'cloud'
// What the owner can do when a model call through the key manager fails, or nothing for an ordinary provider failure.
export function relayFailure(failure: { unreachable: boolean; status?: number }, provider: string, env: Environment = process.env) {
  const desktop = keyManager(env) === 'desktop'
  if (failure.unreachable) return desktop ? 'Open the OpenBorg desktop app. It keeps the model keys for this OpenBorg.' : 'OpenBorg Cloud could not be reached for the model key. Try again.'
  if (failure.status === 402 && desktop) return 'This ' + provider + ' key reached its daily request limit. Raise it in the OpenBorg desktop app: OpenBorg → Model keys.'
  if (failure.status === 403) return desktop ? 'Add ' + (/^[aeioux]/i.test(provider) ? 'an ' : 'a ') + provider + ' key in the OpenBorg desktop app: OpenBorg → Model keys.' : 'Choose a shared ' + provider + ' key for this agent in its model settings.'
}

export function relayRoute(relay: ManagedRoute | undefined, agent: string, provider: Provider): ManagedRoute | undefined {
  return relay && { base: relay.base + '/' + agent + '/' + provider, key: relay.key }
}

export class SharedKeysError extends Error {
  name = 'SharedKeysError'
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const sharedKeyList = z.array(z.object({
  id: z.uuid(), name: z.string().max(200), provider: z.string().max(40), selected: z.boolean(),
})).max(500)

export async function sharedKeys(settings: ManagedRoute, agent: string, change?: { key: string; remove: boolean }, send = fetch) {
  const url = settings.base + '/' + z.uuid().parse(agent) + '/keys' + (change ? '/' + z.uuid().parse(change.key) : '')
  let response
  try {
    response = await send(url, {
      method: change ? change.remove ? 'DELETE' : 'PUT' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { authorization: 'Bearer ' + settings.key },
    })
  } catch {
    throw new SharedKeysError(502, 'OpenBorg Cloud is unavailable')
  }
  // Report the cloud's refusals as a gateway failure. Its 401 is not the owner's session ending.
  if (change && response.status === 404) throw new SharedKeysError(404, 'This shared key is no longer available')
  if (!response.ok) throw new SharedKeysError(502, 'Could not access shared keys')
  if (change) return { saved: true }
  const keys = sharedKeyList.safeParse(await response.json().catch(() => undefined))
  if (!keys.success) throw new SharedKeysError(502, 'Could not access shared keys')
  return keys.data
}
