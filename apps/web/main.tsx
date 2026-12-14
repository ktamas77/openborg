import { lazy, Suspense, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  browserSupportsWebAuthn, startAuthentication, startRegistration,
  type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser'
import './style.css'
import { Billing } from './billing.tsx'
import { McpKeys } from './mcp-keys.tsx'
import { SlackFileShare } from './slack-file-share.tsx'
import { StateExport } from './state-export.tsx'
import { SystemLog } from './system-log.tsx'
import { SystemLoad } from './system-load.tsx'
import { memoryText, nearlyFull, processorText, type Usage } from '../control/computer-usage.ts'
import { SlackWorkspaces } from './slack-workspaces.tsx'
import { Vault } from './vault.tsx'
import { AgentActivity, Automations } from './automations.tsx'
import { Files } from './files.tsx'
import { ComputerMemory } from './computer-memory.tsx'
import { SharedFolder, SharedFolderSwitch } from './shared-folder.tsx'
import { IdleStop } from './idle-stop.tsx'
import { DownloadDesktop } from './desktop-downloads.tsx'
import { TeamInbox, TeamSettings, type Team } from './teamwork.tsx'
import type { Lease } from './computer-stream.ts'
import { mergeOutput, reconcileOutputs, type LiveOutput } from './live-output.ts'
import type { ModelCatalog } from '../control/model-catalog.ts'
import { providerIds, providerNames, type Provider } from '../control/providers.ts'
import { taskLimits, type TaskLimit, type TaskLimits as LimitValues } from '../control/task-limits.ts'
import type { ChecklistItem } from '../control/checklist.ts'
import type { TaskQuestion } from '../control/question.ts'

const macKeyboard = navigator.platform.startsWith('Mac')

const replyMarkup: Components = {
  a: ({ href, children }) => href
    ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
    : <>{children}</>,
  table: ({ children }) => <div className="reply-scroll" role="region" aria-label="Response table" tabIndex={0}>
    <table>{children}</table>
  </div>,
}

type Agent = { id: string; name: string; provider: Provider; model: string; resolution: string }
type SlackApproval = { channel: string; connection: string; message: string; status: string }
type SheetApproval = { resource: string; connection: string; rows: (string | number | boolean)[][]; status: string }
type ConnectorApproval = 'slack' | 'sheets'
const approvalStatus: Record<string, string> = {
  allowed: 'Approved', denied: 'Denied', expired: 'Expired', sending: 'Sending…', sent: 'Sent',
  failed: 'Could not send', uncertain: 'Delivery unconfirmed',
}
type RoutineTiming = { kind: 'once' | 'cron'; when?: string; cron?: string; timezone?: string }
type RoutineProposal = { name: string; status: string } & (
  (RoutineTiming & { action?: undefined; prompt: string }) |
  { action: 'update'; original: string; prompt?: string; schedule?: RoutineTiming; paused?: boolean; profile: string }
)
type Run = {
  mcp_source?: string | null
  agent_source?: string | null
  routine_proposal: RoutineProposal | null
  rename_proposal: { name: string; original: string; status: string } | null
  slack_user?: string | null; slack_reply?: string | null
  review_reason: 'slack_message' | 'slack_notification' | 'sheet_write' | 'interrupted' | null; reviewed_at: string | null
  approval: SlackApproval | null; sheet_approval: SheetApproval | null; id: string; prompt: string; output: string; activity: string[]; status: string; error: string | null; cancel_requested: boolean; profile: string
  limit_reached: TaskLimit | null; checklist: ChecklistItem[] | null; question: TaskQuestion | null }
type Computer = {
  workPaused?: boolean
  status: 'stopped' | 'starting' | 'running'; ownerControl: boolean; haltState: 'enabled' | 'stopping' | 'halted' | 'deleting'
  usage?: Usage
  // The last time the computer started again without being asked, and what it said about it.
  restarted?: { at: string; message?: string }
}
type Passkey = { id: string; label: string }
const Desktop = lazy(() => import('./desktop.tsx'))
const Shell = lazy(() => import('./terminal.tsx'))

const activeRun = (run: Run) => run.status === 'running' || run.status === 'queued'

declare global {
  interface Window {
    // Present in the desktop app for an OpenBorg in Docker on this computer.
    openborgDesktop?: { localPassword(): Promise<{ file: string } | undefined>; signInLocally(): Promise<void> }
  }
}

async function api<T>(path: string, data?: unknown, method = 'POST'): Promise<T> {
  const response = await fetch('/api' + path, data === undefined ? undefined : {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  })
  if (response.status === 204) return undefined as T
  const body = await response.json()
  if (!response.ok) throw Object.assign(new Error(body.error ?? 'Request failed'), { status: response.status })
  return body as T
}

function Brand() {
  return <div className="brand"><span className="brand-icon"><img src="/brand/port-mark.png" alt="" /></span><span>OpenBorg</span></div>
}

function ManagePasskeys({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [keys, setKeys] = useState<Passkey[]>([])
  const [label, setLabel] = useState('My passkey')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const refresh = async () => setKeys(await api<Passkey[]>('/passkeys'))
  useEffect(() => {
    dialog.current?.showModal()
    refresh().catch(failure => setError(failure.message))
  }, [])
  async function update(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await action(); await refresh() }
    catch (failure) { setError((failure as Error).message) }
    finally { setBusy(false) }
  }
  return <dialog ref={dialog} onCancel={close} aria-labelledby="passkey-title">
    <form className="create-form" onSubmit={event => {
      event.preventDefault()
      void update(async () => {
        const { options, attempt } = await api<{ options: PublicKeyCredentialCreationOptionsJSON; attempt: string }>('/passkeys/register/start', {})
        const response = await startRegistration({ optionsJSON: options })
        await api('/passkeys/register/finish', { attempt, response, label })
      })
    }}>
      <h2 id="passkey-title">Passkeys</h2>
      <p>Add a device for passwordless sign-in. Your owner password remains available.</p>
      {keys.map(key => <div className="key-row" key={key.id}>
        <span>{key.label}</span><button type="button" disabled={busy} onClick={() => {
          if (confirm('Remove this passkey?')) void update(async () => { await api('/passkeys/' + key.id + '/remove', {}) })
        }}>Remove</button>
      </div>)}
      <label>Passkey name<input value={label} onChange={event => setLabel(event.target.value)} maxLength={60} required /></label>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions"><button type="button" onClick={close}>Close</button><button className="primary" disabled={busy}>Add passkey</button></div>
    </form>
  </dialog>
}

// OpenBorg Cloud keeps provider keys for its machines, and the desktop app for an OpenBorg on its own computer. An
// installation that uses the provider keys in its .env never enables this.
type KeyManager = 'cloud' | 'desktop'
let managedSetup: Promise<{ sharedKeys: boolean; keyManager?: KeyManager }> | undefined
// Where this installation's model keys come from, once known.
function useKeySource(): KeyManager | 'env' | undefined {
  const [source, setSource] = useState<KeyManager | 'env'>()
  useEffect(() => {
    let current = true
    managedSetup ??= api<{ sharedKeys: boolean; keyManager?: KeyManager }>('/managed').catch(() => {
      managedSetup = undefined
      return { sharedKeys: false }
    })
    void managedSetup.then(result => { if (current) setSource(result.sharedKeys ? result.keyManager ?? 'cloud' : 'env') })
    return () => { current = false }
  }, [])
  return source
}
function useSharedKeys(): KeyManager | undefined {
  const source = useKeySource()
  return source === 'env' ? undefined : source
}
// Where the keys come from, and how to move them. The installation cannot rewrite its own .env and restart itself, so
// the desktop app on the same computer makes the switch.
const keySources = {
  cloud: ['OpenBorg Cloud keeps the model keys.', 'Change them in your OpenBorg Cloud account.'],
  desktop: ['The OpenBorg desktop app on this computer keeps the model keys.', 'Add and change them in its Key vault.'],
  env: ["The model keys come from this installation's .env file.", 'To keep them in the OpenBorg desktop app instead, choose Use these keys in the Key vault of the app.'],
}
function KeySource() {
  const source = useKeySource()
  if (!source) return null
  const [where, change] = keySources[source]
  return <p className="hint key-source"><span>{where}</span> <span>{change}</span></p>
}

// The keys an agent can use from OpenBorg Cloud or the desktop app, across providers. selected marks the agent's choice.
type SharedKey = { id: string; name: string; provider: Provider; selected: boolean }
function useAgentKeys(agentId: string | undefined, version = 0) {
  // Each list remembers its agent, so another agent's keys are never shown or saved while a new list loads.
  const [loaded, setLoaded] = useState<{ agentId: string; keys?: SharedKey[]; failed?: boolean }>()
  useEffect(() => {
    if (!agentId) return
    let current = true
    void api<SharedKey[]>('/agents/' + agentId + '/cloud-keys').then(keys => { if (current) setLoaded({ agentId, keys }) })
      .catch(() => { if (current) setLoaded({ agentId, failed: true }) })
    return () => { current = false }
  }, [agentId, version])
  const own = loaded?.agentId === agentId ? loaded : undefined
  return { keys: own?.keys, failed: own?.failed === true }
}
// The key a model call uses: the agent's choice, or with the desktop app the provider's first key.
function keyInUse(keys: SharedKey[], provider: Provider, manager: KeyManager) {
  const own = keys.filter(key => key.provider === provider)
  return own.find(key => key.selected) ?? (manager === 'desktop' ? own[0] : undefined)
}
const missingKey = (provider: Provider, manager: KeyManager) => manager === 'desktop'
  ? 'No ' + providerNames[provider] + ' key: add one in the desktop app, OpenBorg → Key vault'
  : 'No ' + providerNames[provider] + ' key: share one with this computer in OpenBorg Cloud'

function ModelFields({ agent }: { agent?: Agent }) {
  const sharedKeys = useSharedKeys()
  const { keys, failed: keysFailed } = useAgentKeys(sharedKeys && agent ? agent.id : undefined)
  const [key, setKey] = useState<string>()
  const [provider, setProvider] = useState<Provider>(agent?.provider ?? 'anthropic')
  const [model, setModel] = useState(agent?.model ?? '')
  const [catalog, setCatalog] = useState<ModelCatalog>()
  const [busy, setBusy] = useState(true)
  const [failed, setFailed] = useState(false)
  const [refresh, setRefresh] = useState<{ provider: Provider }>()
  useEffect(() => {
    const path = '/model-catalog/' + provider
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = Date.now() + 35_000
    setBusy(true)
    setFailed(false)
    function load(requestRefresh = false) {
      void (requestRefresh ? api<ModelCatalog>(path + '/refresh', {}) : api<ModelCatalog>(path)).then(result => {
        if (stopped) return
        setCatalog(result)
        const waiting = result.refreshing || result.status === 'pending'
        if (waiting && Date.now() < deadline) timer = setTimeout(load, 700)
        else {
          setBusy(false)
          if (waiting) setFailed(true)
        }
      }).catch(() => {
        if (!stopped) { setFailed(true); setBusy(false) }
      })
    }
    load(refresh?.provider === provider)
    return () => { stopped = true; clearTimeout(timer) }
  }, [provider, refresh])
  const choices = [...(catalog?.models ?? [])]
  const current = agent?.provider === provider ? agent.model : undefined
  if (current && !choices.some(item => item.id === current)) choices.push({ id: current, label: current + ' (saved)' })
  const defaultId = catalog?.defaultModel
  if (defaultId && catalog?.status !== 'ready' && !choices.some(item => item.id === defaultId)) {
    choices.unshift({ id: defaultId, label: defaultId + ' (server default)' })
  }
  const selected = choices.some(item => item.id === model) ? model
    : choices.find(item => item.id === defaultId)?.id ?? choices[0]?.id ?? ''
  // Cloud machines reach providers only through the relay, so they cannot list models. Accept a typed model ID.
  const typed = sharedKeys && catalog?.status === 'unconfigured'
  const notice = typed ? '' : failed ? 'Could not load the model list.'
    : !busy && catalog?.status === 'unconfigured' ? 'Set up this provider on the server to load its models.'
    : !busy && catalog?.status === 'unavailable' ? catalog.models.length ? 'Showing the last available model list.' : 'The provider model list is unavailable.'
    : !busy && catalog?.status === 'ready' && choices.length === 0 ? 'No eligible models were returned.' : ''
  const switchProvider = (next: Provider) => {
    if (next === provider) return
    setProvider(next)
    setModel('')
    setCatalog(undefined)
    setRefresh(undefined)
  }
  // Choosing a key chooses its provider. Choosing another provider takes the key the agent would use there.
  const chosenKey = keys && sharedKeys ? keys.find(item => item.id === key && item.provider === provider)?.id
    ?? keyInUse(keys, provider, sharedKeys)?.id ?? '' : ''
  return <>
    {sharedKeys && agent && <label>Key<select name="key" aria-label="Key" value={chosenKey} disabled={!keys} onChange={event => {
      const next = keys?.find(item => item.id === event.target.value)
      setKey(event.target.value)
      if (next) switchProvider(next.provider)
    }}>
      {!chosenKey && <option value="">{keysFailed ? 'Could not load the keys' : !keys ? 'Loading keys…' : missingKey(provider, sharedKeys)}</option>}
      {providerIds.map(id => {
        const own = keys?.filter(item => item.provider === id) ?? []
        return own.length ? <optgroup key={id} label={providerNames[id]}>{own.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</optgroup> : null
      })}
    </select></label>}
    <label>Provider<select name="provider" aria-label="Provider" value={provider} onChange={event => switchProvider(event.target.value as Provider)}>{providerIds.map(id => <option key={id} value={id}>{providerNames[id]}</option>)}</select></label>
    <div className="model-picker">
      {typed ? <label>Model ID<input key={provider} name="model" defaultValue={current ?? defaultId ?? ''} maxLength={100} required /></label>
        : <label>Model<select name="model" aria-label="Model" value={selected} required onChange={event => setModel(event.target.value)}>
          <option value="" disabled>{busy ? 'Loading models…' : 'Select a model'}</option>
          {choices.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select></label>}
      <button type="button" className="model-refresh" aria-label="Refresh model list" title="Refresh model list" aria-busy={busy}
        disabled={busy} onClick={() => setRefresh({ provider })}>↻</button>
    </div>
    {notice && <p className="hint" role="status">{notice}</p>}
  </>
}

function EditModel({ agent, close, saved }: { agent: Agent; close: () => void; saved: (agent: Agent) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const sharedKeys = useSharedKeys()
  useEffect(() => { dialog.current?.showModal() }, [])
  return <dialog ref={dialog} onCancel={close} aria-labelledby="model-title">
    <form className="create-form" onSubmit={async event => {
      event.preventDefault()
      setPending(true)
      setError('')
      try {
        const { key, ...model } = Object.fromEntries(new FormData(event.currentTarget))
        const updated = await api<Agent>('/agents/' + agent.id + '/model', model)
        // The key is kept by OpenBorg Cloud or the desktop app, which the agent's choice is sent to.
        if (sharedKeys && typeof key === 'string' && key) await api('/agents/' + agent.id + '/cloud-keys', { key, remove: false })
        saved(updated)
      } catch (failure) {
        setError((failure as Error).message)
      } finally {
        setPending(false)
      }
    }}>
      <h2 id="model-title">Agent key and model</h2>
      <ModelFields agent={agent} />
      <KeySource />
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions"><button type="button" onClick={close}>Cancel</button><button className="primary" disabled={pending}>Save model</button></div>
    </form>
  </dialog>
}

function RenameAgent({ agent, close, saved }: { agent: Agent; close: () => void; saved: (agent: Agent) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  useEffect(() => { dialog.current?.showModal() }, [])
  return <dialog ref={dialog} onCancel={close} aria-labelledby="rename-title">
    <form className="create-form" onSubmit={async event => {
      event.preventDefault()
      const name = new FormData(event.currentTarget).get('name')
      setPending(true)
      setError('')
      try { saved(await api<Agent>('/agents/' + agent.id + '/name', { name })) }
      catch (failure) { setError((failure as Error).message) }
      finally { setPending(false) }
    }}>
      <h2 id="rename-title">Rename agent</h2>
      <label>Name<input name="name" defaultValue={agent.name} required maxLength={80} autoFocus /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="actions"><button type="button" onClick={close}>Cancel</button><button className="primary" disabled={pending}>Save name</button></div>
    </form>
  </dialog>
}

function DeleteAgent({ agent, close, deleted }: { agent: Agent; close: () => void; deleted: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  useEffect(() => { dialog.current?.showModal() }, [])
  return <dialog ref={dialog} onCancel={event => pending ? event.preventDefault() : close()} aria-labelledby="delete-title">
    <form className="create-form" onSubmit={async event => {
      event.preventDefault()
      if (pending || name !== agent.name) return
      setPending(true)
      try {
        await api('/agents/' + agent.id, { confirm_name: name }, 'DELETE')
        deleted()
      } catch (failure) { setError((failure as Error).message); setPending(false) }
    }}>
      <h2 id="delete-title">Delete agent</h2>
      <p>This permanently removes the computer, workspace files, browser profiles, conversations, and routines. Export a copy first if you need them.</p>
      <label>Type <strong>{agent.name}</strong> to confirm<input value={name} onChange={event => setName(event.target.value)} required autoFocus autoComplete="off" /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="actions"><button type="button" disabled={pending} onClick={close}>Cancel</button>
        <button disabled={pending || name !== agent.name}>{pending ? 'Deleting…' : 'Delete agent'}</button></div>
    </form>
  </dialog>
}

function SlackChannelSettings({ agent, close }: { agent: Agent; close: () => void }) {
  type Settings = {
    configured: boolean; connections: { id: string; name: string; channels: string[] }[]
    binding: { credential_id: string; channel: string; allowed_users: string[]; share_conversation: boolean } | null
  }
  const dialog = useRef<HTMLDialogElement>(null)
  const path = '/agents/' + agent.id + '/slack'
  const [settings, setSettings] = useState<Settings>()
  const [credential, setCredential] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  useEffect(() => {
    dialog.current?.showModal()
    void api<Settings>(path).then(result => {
      setSettings(result)
      setCredential(result.binding?.credential_id ?? result.connections[0]?.id ?? '')
    }).catch(failure => setError(failure.message))
  }, [path])
  async function save(data: unknown) {
    setError('')
    setPending(true)
    try { await api(path, data); close() }
    catch (failure) { setError((failure as Error).message) }
    finally { setPending(false) }
  }
  const connection = settings?.connections.find(item => item.id === credential)
  return <dialog ref={dialog} onCancel={close} aria-labelledby="slack-channel-title">
    <form className="create-form" onSubmit={event => {
      event.preventDefault()
      const form = new FormData(event.currentTarget)
      void save({ credential, channel: form.get('channel'), users: String(form.get('users') ?? '').split(/[\s,]+/).filter(Boolean), share_conversation: form.has('share_conversation') })
    }}>
      <h2 id="slack-channel-title">Slack channel</h2>
      {settings && !settings.configured && <p>Add a Slack workspace in Settings to connect this agent.</p>}
      {settings?.configured && !settings.connections.length && <p>Grant this agent a Slack bot credential in Vault first.</p>}
      {settings?.configured && !!settings.connections.length && <>
        <p>Allowed Slack users can run this agent by mentioning the bot. Everyone in the channel can read its replies.</p>
        <label>Slack workspace<select value={credential} required onChange={event => setCredential(event.target.value)}>
          {!connection && <option value="">Choose a workspace</option>}
          {settings.connections.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <label>Slack channel ID<select key={credential} name="channel" required defaultValue={settings.binding?.credential_id === credential ? settings.binding?.channel : undefined}>
          {connection?.channels.map(channel => <option key={channel} value={channel}>{channel}</option>)}
        </select></label>
        <label>Allowed Slack member IDs<input name="users" defaultValue={settings.binding?.allowed_users.join(', ')}
          placeholder="U0123456789, U9876543210" maxLength={800} required /></label>
        <label className="checkbox-label"><input name="share_conversation" type="checkbox" defaultChecked={settings.binding?.share_conversation} /> Share new conversations in this channel</label>
        <p>Everyone in the channel can read new chat messages and replies from web, desktop, and MCP. Earlier conversations stay private.</p>
      </>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions">
        {settings?.binding && <button type="button" disabled={pending} onClick={() => void save({ disconnect: true })}>Disconnect</button>}
        <button type="button" onClick={close}>Close</button>
        {settings?.configured && connection && <button className="primary" disabled={pending}>Save channel</button>}
      </div>
    </form>
  </dialog>
}

function BrowserProfiles({ agent, canSwitch, close }: { agent: Agent; canSwitch: boolean; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [list, setList] = useState<{ active: string; profiles: { id: string; name: string }[] }>()
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const path = '/agents/' + agent.id
  const refresh = async () => setList(await api<typeof list>(path + '/profiles'))
  useEffect(() => {
    dialog.current?.showModal()
    refresh().catch(failure => setError(failure.message))
  }, [path])
  async function update(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await action(); await refresh() }
    catch (failure) { setError((failure as Error).message) }
    finally { setBusy(false) }
  }
  return <dialog ref={dialog} onCancel={close} aria-labelledby="profiles-title">
    <div className="create-form">
      <h2 id="profiles-title">Browser profiles</h2>
      <p>{canSwitch ? 'Select which profile to open the next time this computer starts.' : 'Stop the computer before switching profiles.'}</p>
      {list ? list.profiles.map(profile => <div key={profile.id} className="key-row">
        <span>{profile.name}</span>
        {profile.id === list.active ? <span className="chip">Selected</span> :
          <button disabled={!canSwitch || busy} onClick={() => update(async () => { await api(path + '/profile', { profile: profile.id }) })} aria-label={'Use profile ' + profile.name}>Use profile</button>}
      </div>) : <p role="status">Loading profiles…</p>}
      <form className="profile-form" onSubmit={event => {
        event.preventDefault()
        void update(async () => {
          await api(path + '/profiles', { name })
          setName('')
        })
      }}>
        <label>New profile name<input value={name} placeholder="Work" onChange={event => setName(event.target.value)} required maxLength={40} /></label>
        <button type="submit" disabled={busy || !name.trim()}>Add profile</button>
      </form>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions"><button onClick={close}>Close</button></div>
    </div>
  </dialog>
}

function DesktopClipboard({ agent, lease, close }: { agent: Agent; lease: Lease; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const [text, setText] = useState<string>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const path = '/agents/' + agent.id + '/clipboard'
  const loaded = text !== undefined
  // Selected text is one keystroke away from being copied out or replaced by a paste.
  useEffect(() => { if (loaded) field.current?.select() }, [loaded])
  useEffect(() => {
    dialog.current?.showModal()
    api<{ text: string }>(path + '/read', { key: lease.key }).then(result => setText(result.text), failure => {
      setText('')
      setError(failure.message)
    })
  }, [path, lease.key])
  return <dialog ref={dialog} onCancel={close} aria-labelledby="clipboard-title">
    <form className="create-form" onSubmit={async event => {
      event.preventDefault()
      setPending(true)
      setError('')
      try {
        await api(path, { key: lease.key, text })
        close()
      } catch (failure) {
        setError((failure as Error).message)
        setPending(false)
      }
    }}>
      <h2 id="clipboard-title">Desktop clipboard</h2>
      <p>Send text to the desktop, then paste it there with Ctrl+V. On a touch screen, use the Paste key. The box shows what the desktop clipboard holds now. Releasing control clears it.</p>
      <label>Clipboard text<textarea ref={field} rows={6} maxLength={20000} value={text ?? ''} readOnly={!loaded}
        placeholder={loaded ? '' : 'Reading the desktop clipboard…'} onChange={event => setText(event.target.value)} /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="actions"><button type="button" onClick={close}>Close</button><button className="primary" disabled={pending || !loaded}>Send to desktop</button></div>
    </form>
  </dialog>
}

// An agent's own limit: null follows the server default and 0 means no limit.
type AgentLimits = Record<TaskLimit, number | null> & { defaults: LimitValues }
const limitFields = [
  { kind: 'turns', label: 'Turns per task', unit: 'turns' },
  { kind: 'minutes', label: 'Minutes per task', unit: 'minutes' },
] as const

function TaskLimits({ agent, close }: { agent: Agent; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [limits, setLimits] = useState<AgentLimits>()
  const [custom, setCustom] = useState({ turns: false, minutes: false })
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const path = '/agents/' + agent.id + '/limits'
  useEffect(() => {
    dialog.current?.showModal()
    api<AgentLimits>(path).then(saved => {
      setCustom({ turns: !!saved.turns, minutes: !!saved.minutes })
      setLimits(saved)
    }, failure => setError(failure.message))
  }, [path])
  return <dialog ref={dialog} onCancel={close} aria-labelledby="limits-title">
    <form className="create-form" onSubmit={async event => {
      event.preventDefault()
      const form = new FormData(event.currentTarget)
      const chosen = (kind: TaskLimit) => form.get(kind) === 'default' ? null : form.get(kind) === 'none' ? 0 : Number(form.get(kind + '-custom'))
      setPending(true)
      setError('')
      try {
        await api(path, { turns: chosen('turns'), minutes: chosen('minutes') })
        close()
      } catch (failure) {
        setError((failure as Error).message)
        setPending(false)
      }
    }}>
      <h2 id="limits-title">Task limits</h2>
      <p>One turn is one model call, usually one action on the desktop. A task that reaches a limit stops, and you can continue it. These limits apply to {agent.name} only.</p>
      {limits && limitFields.map(({ kind, label, unit }) => {
        const value = limits[kind]
        const standard = limits.defaults[kind]
        return <div className="limit-field" key={kind}>
          <label>{label}<select name={kind} defaultValue={value === null ? 'default' : value ? 'custom' : 'none'}
            onChange={event => setCustom({ ...custom, [kind]: event.target.value === 'custom' })}>
            <option value="default">Server default ({standard ? standard + ' ' + unit : 'no limit'})</option>
            <option value="custom">Custom</option>
            <option value="none">No limit</option>
          </select></label>
          {custom[kind] && <label>Custom {unit}<input name={kind + '-custom'} type="number" inputMode="numeric" min={1} max={taskLimits[kind].most} step={1} required
            defaultValue={value || standard || taskLimits[kind].standard} /></label>}
        </div>
      })}
      {!limits && !error && <p>Loading…</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions"><button type="button" onClick={close}>Cancel</button><button className="primary" disabled={pending || !limits}>Save limits</button></div>
    </form>
  </dialog>
}

function CreateAgent({ close, create }: { close: () => void; create: (agent: Agent) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => { dialog.current?.showModal() }, [])
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSaving(true)
    setError('')
    try {
      const agent = await api<Agent>('/agents', Object.fromEntries(new FormData(event.currentTarget)))
      create(agent)
    } catch (failure) { setError((failure as Error).message) }
    finally { setSaving(false) }
  }
  return <dialog ref={dialog} onCancel={close} aria-labelledby="create-title">
    <form className="create-form" onSubmit={submit}>
      <h2 id="create-title">Create an agent</h2>
      <label>Name<input name="name" placeholder="Researcher" required maxLength={80} autoFocus /></label>
      <label>Instructions<textarea name="instructions" rows={4} placeholder="What should this agent do?" maxLength={4000} /></label>
      <ModelFields />
      <label>Desktop resolution<select name="resolution"><option>1280x800</option><option>1600x900</option><option>1920x1080</option></select></label>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions"><button type="button" onClick={close}>Cancel</button><button className="primary" disabled={saving}>{saving ? 'Creating…' : 'Create agent'}</button></div>
    </form>
  </dialog>
}

const reviewDescription = {
  slack_message: 'Check the destination in Slack before repeating this message.',
  sheet_write: 'Check the spreadsheet range before repeating this update.',
  slack_notification: 'Check Slack for the automation notification before repeating it.',
  interrupted: 'Check the workspace and any external changes before repeating this task.',
}

function ApprovalCard({ label, destination, status, canDecide, disabled, onDecision, children, allowLabel = 'Allow once' }: {
  label: string; destination: string; status: string; canDecide: boolean; disabled: boolean;
  onDecision: (decision: 'allow' | 'deny') => void; children?: React.ReactNode; allowLabel?: string
}) {
  return <div className="approval" role="group" aria-label={label}>
    <strong>{label}</strong>
    <p>{destination}</p>
    {children}
    {canDecide ? <div className="actions">
      <button disabled={disabled} onClick={() => onDecision('deny')}>Deny</button>
      <button className="primary" disabled={disabled} onClick={() => onDecision('allow')}>{allowLabel}</button>
    </div> : <small>{status === 'sent' && label === 'Google Sheets update' ? 'Updated' : approvalStatus[status] ?? 'Approval unavailable'}</small>}
  </div>
}

function routineTimingText(schedule: RoutineTiming) {
  if (schedule.kind === 'once') return 'One time · ' + schedule.when
  const [minute, hour, monthDay, month, weekDay] = (schedule.cron ?? '').trim().toUpperCase().split(/\s+/)
  const time = hour?.padStart(2, '0') + ':' + minute?.padStart(2, '0')
  if (/^\d{1,2}$/.test(minute) && /^\d{1,2}$/.test(hour) && monthDay === '*' && month === '*') {
    if (['1-5', 'MON-FRI'].includes(weekDay)) return 'Weekdays · ' + time + ' · ' + schedule.timezone
    if (['0,6', '6,0', '6,7', '7,6', 'SAT,SUN', 'SUN,SAT'].includes(weekDay)) return 'Weekends · ' + time + ' · ' + schedule.timezone
  }
  return 'Recurring · ' + schedule.cron + ' · ' + schedule.timezone
}

function Workspace({ agent, onUpdate, onDelete, linkedRun, onLinkedRun }: {
  agent: Agent; onUpdate: (agent: Agent) => void; onDelete: () => void; linkedRun?: string; onLinkedRun: () => void
}) {
  const removeDeletedAgent = useEffectEvent(onDelete)
  const agentSettings = useRef<HTMLDialogElement>(null)
  const [teamInbox, setTeamInbox] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [editingModel, setEditingModel] = useState(false)
  const [keysVersion, setKeysVersion] = useState(0)
  const keySource = useKeySource()
  const { keys: agentKeys } = useAgentKeys(keySource && keySource !== 'env' ? agent.id : undefined, keysVersion)
  // The key and model the agent's model calls use, shown under its name.
  const keyLabel = keySource === 'env' ? providerNames[agent.provider] + ' key from .env'
    : keySource && agentKeys ? keyInUse(agentKeys, agent.provider, keySource)?.name ?? 'No ' + providerNames[agent.provider] + ' key' : undefined
  const [sharingFile, setSharingFile] = useState<string>()
  const [deleting, setDeleting] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [editingSlack, setEditingSlack] = useState(false)
  const [editingLimits, setEditingLimits] = useState(false)
  const [sharing, setSharing] = useState(false)
  const [choosingMemory, setChoosingMemory] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [profiles, setProfiles] = useState(false)
  // The dialog belongs to one takeover, so it closes when control is released or expires.
  const [clipboardLease, setClipboardLease] = useState<string>()
  const [files, setFiles] = useState(false)
  const [computer, setComputer] = useState<Computer>({ status: 'stopped', ownerControl: false, haltState: 'enabled' })
  const [restartSeen, setRestartSeen] = useState('')
  const computerRevision = useRef(0)
  const [runs, setRuns] = useState<Run[]>([])
  const [olderRuns, setOlderRuns] = useState<Run[]>([])
  const [olderAvailable, setOlderAvailable] = useState(true)
  const olderAnchor = useRef<{ top: number; height: number }>(undefined)
  const [prompt, setPrompt] = useState('')
  const [tab, setTab] = useState<'desktop' | 'terminal' | 'activity'>('desktop')
  const [lease, setLease] = useState<Lease>()
  const [desktopHandoff, setDesktopHandoff] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState('')
  const running = runs.find(activeRun)
  const halted = computer.haltState !== 'enabled'
  const waitingApproval = !halted && !running?.cancel_requested
    ? running?.sheet_approval?.status === 'pending' ? 'sheets' : running?.approval?.status === 'pending' ? 'slack' : undefined
    : undefined
  const base = '/agents/' + agent.id
  const historyPane = useRef<HTMLDivElement>(null)
  const latestRun = runs.at(-1)
  const previousLatestRun = useRef<string>(undefined)
  const historyScroll = useRef({ follow: true, scrollingDown: false, lastTop: 0 })
  // Reply text streams in ahead of the saved reply. The saved copy from polling stays the source of truth.
  const [live, setLive] = useState<Record<string, LiveOutput>>({})
  const savedRuns = useRef(runs)
  const replyText = (run: Run) => {
    const streamed = activeRun(run) ? live[run.id]?.text : undefined
    return streamed && streamed.length > run.output.length ? streamed : run.output
  }
  useEffect(() => {
    savedRuns.current = runs
    setLive(current => reconcileOutputs(current, runs.map(run => ({ id: run.id, output: run.output, active: activeRun(run) }))))
  }, [runs])
  useEffect(() => {
    let source: EventSource | undefined
    // A hidden tab releases its connection. Browsers allow only a few per server without HTTP/2.
    const connect = () => {
      if (document.visibilityState !== 'visible') {
        source?.close()
        source = undefined
      } else if (!source) {
        source = new EventSource('/api' + base + '/events')
        source.onmessage = message => {
          const { run, at, text } = JSON.parse(message.data) as { run: string; at: number; text: string }
          const saved = savedRuns.current.find(item => item.id === run)?.output ?? ''
          setLive(current => ({ ...current, [run]: mergeOutput(current[run], saved, { at, text }) }))
        }
      }
    }
    connect()
    document.addEventListener('visibilitychange', connect)
    return () => {
      document.removeEventListener('visibilitychange', connect)
      source?.close()
    }
  }, [base])
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const update = async () => {
      const revision = computerRevision.current
      const [state, history] = await Promise.allSettled([api<Computer>(base + '/computer'), api<Run[]>(base + '/runs')])
      if (stopped) return
      if ((state.status === 'rejected' && state.reason?.status === 404) || (state.status === 'fulfilled' && state.value.haltState === 'deleting')) {
        removeDeletedAgent()
        return
      }
      if (state.status === 'fulfilled' && revision === computerRevision.current) {
        setComputer(state.value)
        if (state.value.haltState !== 'enabled') {
          setLease(undefined)
          setTab(current => current === 'terminal' ? 'desktop' : current)
        }
      }
      if (history.status === 'fulfilled') setRuns(history.value)
      timer = setTimeout(update, 950)
    }
    update()
    return () => { stopped = true; clearTimeout(timer) }
  }, [base])
  useEffect(() => {
    if (!lease) return
    const release = () => fetch('/api' + base + '/release', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: lease.key }), keepalive: true,
    }).catch(() => {})
    const timeout = setTimeout(() => { setLease(undefined); setTab('desktop') }, lease.until - Date.now())
    window.addEventListener('pagehide', release)
    return () => {
      window.removeEventListener('pagehide', release)
      clearTimeout(timeout)
      void release()
    }
  }, [base, lease])
  function trackHistoryScroll() {
    const pane = historyPane.current
    if (!pane) return
    const state = historyScroll.current
    const nearEnd = pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 56
    if (!state.scrollingDown || pane.scrollTop < state.lastTop || nearEnd) {
      state.follow = nearEnd
      state.scrollingDown = false
    }
    state.lastTop = pane.scrollTop
  }

  useLayoutEffect(() => {
    const pane = historyPane.current
    const state = historyScroll.current
    const first = !previousLatestRun.current
    previousLatestRun.current = latestRun?.id
    if (!pane || !latestRun || !state.follow || pane.scrollHeight - pane.clientHeight <= pane.scrollTop) return
    state.scrollingDown = true
    state.lastTop = pane.scrollTop
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    pane.scrollTo({ top: pane.scrollHeight, behavior: first || reduceMotion ? 'instant' : 'smooth' })
  }, [latestRun?.id, latestRun && replyText(latestRun), latestRun?.status, waitingApproval])

  useLayoutEffect(() => {
    const pane = historyPane.current
    const anchor = olderAnchor.current
    if (pane && anchor) pane.scrollTop = anchor.top + pane.scrollHeight - anchor.height
    olderAnchor.current = undefined
  }, [olderRuns])

  // A link to one turn pages back until that turn is loaded, then shows it. Links reach the latest 1,000 turns.
  const [shownRun, setShownRun] = useState<string>()
  const seekingRun = useRef(false)
  const loaded = runs.length > 0
  useEffect(() => {
    if (!linkedRun || !loaded || seekingRun.current) return
    seekingRun.current = true
    void (async () => {
      let page = runs
      const older: Run[] = []
      for (let pages = 0; !page.some(run => run.id === linkedRun) && page.length === 40 && pages < 24; pages++) {
        page = await api<Run[]>(base + '/runs?before=' + page[0].id)
        older.unshift(...page)
      }
      if (older.length) {
        setOlderAvailable(page.length === 40)
        setOlderRuns(older)
      }
      if (page.some(run => run.id === linkedRun)) setShownRun(linkedRun)
    })().catch(() => {}).finally(onLinkedRun)
  }, [linkedRun, loaded])
  useLayoutEffect(() => {
    const turn = shownRun && document.getElementById('run-' + shownRun)
    if (!turn) return
    historyScroll.current.follow = false
    historyScroll.current.scrollingDown = false
    turn.scrollIntoView({ block: 'start' })
  }, [shownRun])

  async function loadOlder() {
    const pane = historyPane.current
    const first = (olderRuns[0] ?? runs[0])?.id
    if (!first || !pane) return
    const page = await api<Run[]>(base + '/runs?before=' + first)
    historyScroll.current.follow = false
    historyScroll.current.scrollingDown = false
    olderAnchor.current = { top: pane.scrollTop, height: pane.scrollHeight }
    setOlderAvailable(page.length === 40)
    setOlderRuns(previous => [...page, ...previous])
  }

  async function action(label: string, task: () => Promise<void>) {
    setPending(label)
    setError('')
    try { await task() }
    catch (failure) { setError((failure as Error).message) }
    finally { setPending('') }
  }
  function lifecycle(actionName: string) {
    action(actionName, async () => {
      const updated = await api<Computer>(base + '/computer', { action: actionName })
      computerRevision.current++
      setComputer(updated)
    })
  }
  function releaseControl(lease: Lease) {
    void action('release', async () => {
      setDesktopHandoff(tab === 'desktop')
      try {
        await api(base + '/release', { key: lease.key })
        computerRevision.current++
        setComputer(current => ({ ...current, ownerControl: false }))
        setLease(undefined)
        setTab('desktop')
      } finally { setDesktopHandoff(false) }
    })
  }
  function emergency(actionName: 'halt' | 'resume') {
    void action(actionName, async () => {
      await api(base + '/' + actionName, {})
      setComputer(await api<Computer>(base + '/computer'))
      if (actionName === 'halt') { setLease(undefined); setTab('desktop') }
    })
  }
  async function takeOver(next: 'desktop' | 'terminal') {
    if (lease) { setTab(next); return }
    await action('takeover', async () => {
      if (running) {
        await api(base + '/runs/' + running.id + '/cancel', {})
        for (let attempt = 0; attempt < 35; attempt++) {
          const history = await api<Run[]>(base + '/runs')
          if (!history.some(activeRun)) break
          await new Promise(resolve => setTimeout(resolve, 800))
        }
      }
      setDesktopHandoff(next === 'desktop')
      try {
        setLease(await api<Lease>(base + '/takeover', {}))
        setTab(next)
      } finally { setDesktopHandoff(false) }
    })
  }
  function decide(runId: string, kind: ConnectorApproval, decision: 'allow' | 'deny') {
    void action('approval', async () => {
      await api(base + '/runs/' + runId + '/approval', { decision, kind })
      setRuns(await api<Run[]>(base + '/runs'))
    })
  }
  function markReviewed(runId: string) {
    void action('review', async () => {
      await api(base + '/runs/' + runId + '/review', {})
      setRuns(await api<Run[]>(base + '/runs'))
    })
  }
  const online = !halted && computer.status === 'running'
  const canRun = online && !computer.workPaused && !pending && !running && !lease && !computer.ownerControl
  const canSend = canRun && !!prompt.trim()
  // A task is a typed prompt, an answer chosen from the agent's question, or the continuation of a task that stopped at its limit.
  const send = (task: { prompt: string } | { continues: string }) => action('prompt', async () => {
    await api(base + '/runs', task)
    historyScroll.current.follow = true
    // Choosing an answer leaves a half-typed message where it is.
    if ('prompt' in task && task.prompt === prompt) setPrompt('')
    setRuns(await api<Run[]>(base + '/runs'))
  })
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (canSend) await send({ prompt })
  }
  return <div className="workspace">
    <header className="workspace-header">
      <div className="workspace-identity">
        <div className="breadcrumb">Agents / Workspace</div>
        <div className="agent-title">
          <h1>{agent.name}</h1>
          <button className="rename-agent" aria-label="Rename agent" aria-haspopup="dialog" title="Rename agent" onClick={() => setRenaming(true)}>
            <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
              <path d="M13.5 6.5l4 4M4 20l5-.9L20 8l-4-4L4.9 15z" />
            </svg>
          </button>
        </div>
        <button className="model-trigger" aria-haspopup="dialog" aria-label={`Change key and model (${keyLabel ? keyLabel + ', ' : ''}${agent.model})`} onClick={() => setEditingModel(true)}>
          <span>{keyLabel && <><span className="model-key">{keyLabel}</span> · </>}<span>{agent.model}</span></span> <span aria-hidden="true">⌄</span>
        </button>
      </div>
      <div className="workspace-toolbar">
        <div className="actions workspace-tools" role="group" aria-label="Agent tools">
          <button disabled={!online} onClick={() => setFiles(true)}>Files</button>
          <button onClick={() => setTeamInbox(true)}>Team inbox</button>
          <button aria-haspopup="dialog" onClick={() => agentSettings.current?.showModal()}>Agent settings</button>
        </div>
        <div className="actions workspace-computer" role="group" aria-label="Computer controls">
          {computer.haltState === 'halted'
            ? <button className="primary" disabled={!!pending || !!running} onClick={() => emergency('resume')}>Resume agent</button>
            : computer.haltState === 'stopping'
              ? <button disabled={!!pending} onClick={() => emergency('halt')}>Retry stop</button>
              : computer.status === 'stopped' ? <button className="primary" disabled={!!pending} onClick={() => lifecycle('start')}>Start computer</button>
            : <><button disabled={!!pending || !!running || computer.ownerControl} onClick={() => lifecycle('restart')}>Restart</button><button disabled={!!pending || !!running || computer.ownerControl} onClick={() => lifecycle('stop')}>Stop</button></>}
          <span className={'status ' + computer.status} role="status"><i />
            {computer.haltState === 'stopping' ? 'Stopping agent…' : halted ? 'Agent halted' : computer.status}
          </span>
        </div>
      </div>
    </header>
    <dialog ref={agentSettings} aria-labelledby="agent-settings-title" className="workspace-settings">
      <div className="key-row"><h2 id="agent-settings-title">Agent settings</h2>
        <form method="dialog"><button>Close</button></form>
      </div>
      <section>
        <button aria-labelledby="agent-slack" aria-describedby="agent-slack-help" onClick={() => { agentSettings.current?.close(); setEditingSlack(true) }}>
          <strong id="agent-slack">Slack</strong><small id="agent-slack-help">Choose the channel this agent uses for conversations.</small>
        </button>
        <button aria-labelledby="agent-limits" aria-describedby="agent-limits-help" onClick={() => { agentSettings.current?.close(); setEditingLimits(true) }}>
          <strong id="agent-limits">Task limits</strong><small id="agent-limits-help">Set how many turns and minutes one task may take.</small>
        </button>
        <button aria-labelledby="agent-shared" aria-describedby="agent-shared-help" onClick={() => { agentSettings.current?.close(); setSharing(true) }}>
          <strong id="agent-shared">Shared folder</strong><small id="agent-shared-help">Choose what this agent may do in the folder that agents share.</small>
        </button>
        <button aria-labelledby="agent-memory" aria-describedby="agent-memory-help" onClick={() => { agentSettings.current?.close(); setChoosingMemory(true) }}>
          <strong id="agent-memory">Computer memory</strong><small id="agent-memory-help">Choose how much memory this agent’s computer gets.</small>
        </button>
        <button aria-labelledby="agent-export" aria-describedby="agent-export-help" onClick={() => { agentSettings.current?.close(); setExporting(true) }}>
          <strong id="agent-export">Export</strong><small id="agent-export-help">Download a copy of the agent’s workspace and state.</small>
        </button>
        <button aria-labelledby="agent-delete" aria-describedby="agent-delete-help" onClick={() => { agentSettings.current?.close(); setDeleting(true) }}>
          <strong id="agent-delete">Delete agent</strong><small id="agent-delete-help">Permanently remove this agent and its data.</small>
        </button>
      </section>
    </dialog>
    {deleting && <DeleteAgent agent={agent} close={() => setDeleting(false)} deleted={onDelete} />}
    {teamInbox && <TeamInbox agent={agent.id} close={() => setTeamInbox(false)} request={api} />}
    {profiles && <BrowserProfiles agent={agent} canSwitch={computer.status === 'stopped' && !running} close={() => setProfiles(false)} />}
    {lease && clipboardLease === lease.key && <DesktopClipboard agent={agent} lease={lease} close={() => setClipboardLease(undefined)} />}
    {files && <Files agentId={agent.id} close={() => setFiles(false)} request={api} />}
    {renaming && <RenameAgent agent={agent} close={() => setRenaming(false)} saved={updated => { onUpdate(updated); setRenaming(false) }} />}
    {exporting && <StateExport agent={agent} canExport={computer.status === 'stopped' && !running} close={() => setExporting(false)} />}
    {editingModel && <EditModel agent={agent} close={() => setEditingModel(false)} saved={updated => { onUpdate(updated); setKeysVersion(version => version + 1); setEditingModel(false) }} />}
    {sharingFile && <SlackFileShare agent={agent.id} run={sharingFile} close={() => setSharingFile(undefined)} request={api} />}
    {editingSlack && <SlackChannelSettings agent={agent} close={() => setEditingSlack(false)} />}
    {editingLimits && <TaskLimits agent={agent} close={() => setEditingLimits(false)} />}
    {sharing && <SharedFolder agent={agent} canChange={computer.status === 'stopped' && !running} close={() => setSharing(false)} request={api} />}
    {choosingMemory && <ComputerMemory agent={agent} close={() => setChoosingMemory(false)} request={api} />}
    {error && <div className="problem" role="alert">{error}</div>}
    <div className="panes">
      <section className="panel conversation" aria-label="Conversation">
        <div className="panel-title">
          <h2>Conversation</h2>
          {running && <span className="chip">{running.cancel_requested ? 'Cancelling…' : waitingApproval ? 'Approval needed' : running.status}</span>}
          <button disabled={!!pending} aria-pressed={!!computer.workPaused} title="Pause starting new tasks. Work already running can finish."
            onClick={() => void action('pause', async () => {
              const { workPaused } = await api<{ workPaused: boolean }>(base + '/work-pause', { paused: !computer.workPaused })
              setComputer(current => ({ ...current, workPaused }))
            })}>{computer.workPaused ? 'Resume work' : 'Pause work'}</button>
          {!halted && <button disabled={pending === 'halt'} onClick={() => emergency('halt')}>Emergency stop</button>}
        </div>
        <div className="history" aria-live="polite" ref={historyPane} onScroll={trackHistoryScroll}>
          {!runs.length && <div className="conversation-empty"><span className="prompt-glyph">&gt;_</span><h3>Give {agent.name} a task</h3><p>Ask your agent to research a page, use its desktop, or save a file to the workspace.</p></div>}
          {olderAvailable && runs.length === 40 && <button className="load-history" disabled={pending === 'older'}
            onClick={() => void action('older', loadOlder)}>Load earlier messages</button>}
          {[...olderRuns.filter(run => !runs.some(current => current.id === run.id)), ...runs].map(run => <article
            className={run.id === shownRun ? 'run linked' : 'run'} id={'run-' + run.id} aria-current={run.id === shownRun ? 'location' : undefined} key={run.id}>
            <div className="message user"><span>{run.slack_user ? 'Slack · ' + run.slack_user : run.mcp_source ? 'MCP · ' + run.mcp_source : run.agent_source ?? 'You'}</span><p>{run.prompt}</p></div>
            <div className="message response"><span>{agent.name} <small>{run.profile !== 'Default' ? run.profile + ' · ' : ''}{run.review_reason ? 'Needs review' : run.limit_reached ? 'stopped' : run.question && run.id === runs.at(-1)?.id ? 'Needs answer' : run.status}</small></span>
              {run.activity.length > 0 && <details><summary>{run.activity.length} tool {run.activity.length === 1 ? 'call' : 'calls'}</summary><p>{run.activity.join(' → ')}</p></details>}
              {!!run.checklist?.length && <ul className="checklist" aria-label="Checklist">{run.checklist.map((item, index) => <li key={index}>
                <label className="checkbox-label"><input type="checkbox" disabled checked={item.status === 'done'} /><span>{item.text}{item.status === 'in_progress' && <small> · in progress</small>}</span></label>
              </li>)}</ul>}
              {replyText(run) ? <div className="reply"><Markdown skipHtml disallowedElements={['img']} remarkPlugins={[remarkGfm]}
                urlTransform={url => /^https?:\/\//i.test(url) ? url : undefined} components={replyMarkup}>{replyText(run)}</Markdown></div>
                : activeRun(run) && <p>Working…</p>}
              {run.error && <p className="error">{run.error}</p>}
              {run.limit_reached && run.id === runs.at(-1)?.id && <button disabled={!canRun} onClick={() => void send({ continues: run.id })}>Continue</button>}
              {run.question && <div className="approval" role="group" aria-label="Question">
                <p className="approval-message">{run.question.question}</p>
                {/* Only the latest task can be answered. An earlier question stays as a record of what was asked. */}
                {run.id === runs.at(-1)?.id
                  ? <div className="actions">{run.question.options.map((option, index) => <button key={index} disabled={!canRun}
                    onClick={() => void send({ prompt: option })}>{option}</button>)}</div>
                  : <ul>{run.question.options.map((option, index) => <li key={index}>{option}</li>)}</ul>}
              </div>}
              {run.slack_user && online && <button onClick={() => setSharingFile(run.id)}>Share file in Slack</button>}
              {run.rename_proposal && <ApprovalCard label="Proposed agent name" destination={run.rename_proposal.name}
                status={run.rename_proposal.status === 'pending' ? 'expired' : run.rename_proposal.status}
                canDecide={run.rename_proposal.status === 'pending' && run.rename_proposal.original === agent.name &&
                  !run.cancel_requested && ['running', 'completed'].includes(run.status)}
                disabled={!!pending} onDecision={decision => void action('rename', async () => {
                  const updated = await api<Agent>(base + '/runs/' + run.id + '/name', { decision: decision === 'allow' ? 'allowed' : 'denied' })
                  onUpdate(updated)
                  setRuns(await api<Run[]>(base + '/runs'))
                })} />}
              {run.routine_proposal && <ApprovalCard label={run.routine_proposal.action === 'update' ? 'Proposed routine change' : 'Proposed routine'}
                destination={run.routine_proposal.name}
                status={run.routine_proposal.status === 'pending' ? 'expired' : run.routine_proposal.status}
                canDecide={run.routine_proposal.status === 'pending' && !run.cancel_requested &&
                  ['running', 'completed'].includes(run.status)}
                disabled={!!pending} allowLabel={run.routine_proposal.action === 'update' ? 'Apply change' : 'Enable routine'}
                onDecision={decision => void action('routine', async () => {
                  await api(base + '/runs/' + run.id + '/routine', { decision: decision === 'allow' ? 'allowed' : 'denied' })
                  setRuns(await api<Run[]>(base + '/runs'))
                })}>
                {run.routine_proposal.prompt && <p className="approval-message">{run.routine_proposal.prompt}</p>}
                {run.routine_proposal.action === 'update' ? <>
                  {run.routine_proposal.original !== run.routine_proposal.name && <p>Rename from {run.routine_proposal.original}</p>}
                  {run.routine_proposal.schedule && <p>{routineTimingText(run.routine_proposal.schedule)}</p>}
                  {run.routine_proposal.paused !== undefined && <p>{run.routine_proposal.paused ? 'Pause routine' : 'Resume routine'}</p>}
                  <p>Browser profile · {run.routine_proposal.profile}</p>
                </> : <p>{routineTimingText(run.routine_proposal)} · {run.profile}</p>}
              </ApprovalCard>}
              {run.slack_reply && <small>{run.slack_user ? 'Slack reply' : 'Slack delivery'} · {run.slack_reply === 'uncertain' ? 'unconfirmed' : run.slack_reply}</small>}
              {run.approval && <ApprovalCard label="Slack message" status={run.approval.status}
                destination={run.approval.connection + ' · ' + run.approval.channel}
                canDecide={waitingApproval === 'slack' && running?.id === run.id} disabled={!!pending}
                onDecision={decision => decide(run.id, 'slack', decision)}>
                <p className="approval-message">{run.approval.message}</p>
              </ApprovalCard>}
              {run.sheet_approval && <ApprovalCard label="Google Sheets update" status={run.sheet_approval.status}
                destination={run.sheet_approval.connection + ' · ' + run.sheet_approval.resource}
                canDecide={waitingApproval === 'sheets' && running?.id === run.id} disabled={!!pending}
                onDecision={decision => decide(run.id, 'sheets', decision)}>
                <pre className="approval-cells">{run.sheet_approval.rows.map(row => JSON.stringify(row)).join('\n')}</pre>
              </ApprovalCard>}
              {run.review_reason && <div className="approval">
                <p>{reviewDescription[run.review_reason]}</p>
                <button disabled={!!pending} onClick={() => markReviewed(run.id)}>Mark reviewed</button>
              </div>}
              {run.reviewed_at && <small>Reviewed</small>}
            </div>
          </article>)}
        </div>
        <form className="composer" onSubmit={submit}>
          <label className="visually-hidden" htmlFor="prompt">Message {agent.name}</label>
          <textarea id="prompt" rows={3} placeholder={'Message ' + agent.name + '…'} value={prompt} maxLength={10000} enterKeyHint="send" onChange={event => setPrompt(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.ctrlKey || event.metaKey || event.shiftKey ||
                  event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
              event.preventDefault()
              const field = event.currentTarget
              if (event.altKey) {
                const { selectionStart, selectionEnd, value, maxLength } = field
                if (value.length - (selectionEnd - selectionStart) < maxLength) {
                  field.setRangeText('\n', selectionStart, selectionEnd, 'end')
                  setPrompt(field.value)
                }
              } else if (canSend && !event.repeat) {
                field.form?.requestSubmit()
              }
            }} />
          <div className="actions">
            <small className="composer-shortcut"><kbd>{macKeyboard ? '⌥↵' : 'Alt+Enter'}</kbd> New line</small>
            {running ? <button type="button" disabled={!!pending || running.cancel_requested} onClick={() => action('cancel', async () => { await api(base + '/runs/' + running.id + '/cancel', {}) })}>Cancel run</button>
              : <button className="primary" disabled={!canSend} aria-keyshortcuts="Enter" title="Send task (Enter)">
                Send task <kbd className="send-shortcut" aria-hidden="true">↵</kbd>
              </button>}
          </div>
        </form>
      </section>
      <section className={'panel desktop' + (expanded ? ' desktop-expanded' : '')} aria-label="Agent computer">
        <div className="panel-title desktop-title">
          <div className="tabs" aria-label="Workspace panels">
            <button className={tab === 'desktop' ? 'active' : ''} aria-pressed={tab === 'desktop'} onClick={() => setTab('desktop')}>Live desktop</button>
            <button className={tab === 'terminal' ? 'active' : ''} aria-pressed={tab === 'terminal'} disabled={!online || !!pending || !!running || (computer.ownerControl && !lease)} onClick={() => takeOver('terminal')}>Terminal</button>
            <button className={tab === 'activity' ? 'active' : ''} aria-pressed={tab === 'activity'} disabled={!!lease || expanded}
              onClick={() => setTab('activity')}>Activity</button>
          </div>
          {tab !== 'activity' && (lease
            ? <button onClick={() => releaseControl(lease)} disabled={!!pending}>Release control</button>
            : <button onClick={() => takeOver('desktop')} disabled={!online || !!pending || computer.ownerControl}>{running ? 'Cancel and take over' : 'Take over'}</button>)}
        </div>
        {tab === 'activity' ? <AgentActivity agent={agent} request={api} /> : online && (lease || !computer.ownerControl || desktopHandoff)
          ? <Suspense fallback={<div className="screen offline" role="status">Connecting…</div>}>
            {tab === 'terminal' && lease ? <Shell agent={agent} lease={lease} /> : <Desktop agent={agent} lease={lease} handoff={desktopHandoff} />}
          </Suspense>
          : <div className="screen offline">
            <img src="/brand/port-mascot.png" alt="" />
            <h3>{halted ? 'Agent halted' : computer.ownerControl ? 'Private takeover active' : computer.status === 'starting' ? 'Starting desktop' : 'Computer is offline'}</h3>
            <p>{halted ? 'Tasks and automations are paused until you resume the agent.' : computer.ownerControl ? 'Another session has keyboard and mouse control.' : computer.status === 'starting' ? 'Chromium and the desktop are getting ready.' : "Start the computer to open your agent’s Linux desktop."}</p>
          </div>}
        {tab !== 'activity' && computer.restarted && computer.restarted.at !== restartSeen && <p className="problem computer-restarted" role="status">
          <span>This computer started again by itself at {new Date(computer.restarted.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}, and its open pages are gone.
            {computer.restarted.message && <> It said: “{computer.restarted.message}”</>}</span>
          <button onClick={() => {
            setRestartSeen(computer.restarted!.at)
            api(base + '/computer/restarted', {}, 'DELETE').catch(() => {})
          }}>Dismiss</button>
        </p>}
        {tab !== 'activity' && <div className="computer-footer"><span>{lease ? 'Keyboard and mouse enabled' : 'Watch only'}</span><span>XFCE · {agent.resolution} · Chromium</span>
          {computer.usage && <span className={nearlyFull(computer.usage) ? 'error' : undefined}
            title={nearlyFull(computer.usage) ? 'Memory is almost full. A page that needs more makes the computer start again.' : undefined}>
            Processor {processorText(computer.usage.cpu)} · Memory {memoryText(computer.usage)}{nearlyFull(computer.usage) && ' · almost full'}</span>}
          {computer.usage && nearlyFull(computer.usage) && !expanded && <button onClick={() => setChoosingMemory(true)}>More memory</button>}
          {lease && tab === 'desktop' && <button onClick={() => setClipboardLease(lease.key)}>Clipboard</button>}
          {!expanded && <button onClick={() => setProfiles(true)}>Browser profiles</button>}
          {(online || expanded) && <button className="mobile-only" onClick={() => setExpanded(value => !value)}>{expanded ? 'Exit expanded view' : 'Expand desktop'}</button>}
        </div>}
      </section>
    </div>
  </div>
}

function App() {
  // Electron exposes WebAuthn even when the desktop authenticator is unavailable.
  const passkeysAvailable = !navigator.userAgent.includes(' openborg-desktop/') && browserSupportsWebAuthn()
  const [agents, setAgents] = useState<Agent[]>()
  const [team, setTeam] = useState<Team>()
  const [teamSettings, setTeamSettings] = useState(false)
  const [working, setWorking] = useState<Set<string>>(() => new Set())
  const hasAgents = Boolean(agents?.length)
  useEffect(() => {
    if (!hasAgents) {
      setWorking(new Set())
      return
    }
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const { working: ids } = await api<{ working: string[] }>('/agents/activity')
        if (!stopped) setWorking(previous => previous.size === ids.length && ids.every(id => previous.has(id))
          ? previous : new Set(ids))
      } catch {
        // Keep the last known status during a short connection loss.
      } finally {
        if (!stopped) timer = setTimeout(refresh, 2200)
      }
    }
    void refresh()
    return () => { stopped = true; clearTimeout(timer) }
  }, [hasAgents])
  const [menuOpen, setMenuOpen] = useState(false)
  const settingsDialog = useRef<HTMLDialogElement>(null)
  const accountMenu = useRef<HTMLDetailsElement>(null)
  // The version this server runs, shown at the foot of the sidebar, and whether it still answers. The workspace says
  // when it does not, such as while OpenBorg restarts or Docker is stopped, and when it answers again.
  const [version, setVersion] = useState('')
  const [connection, setConnection] = useState<'up' | 'down' | 'back'>('up')
  useEffect(() => {
    let timer: number | undefined
    let down = false
    let checking = false
    let ended = false
    async function check() {
      if (checking || ended) return
      checking = true
      window.clearTimeout(timer)
      let answered = false
      try {
        const response = await fetch('/health', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
        answered = response.ok
        if (answered) setVersion(String((await response.json()).version ?? ''))
      } catch {
        // Not answering.
      }
      checking = false
      if (ended) return
      if (!answered) {
        down = true
        setConnection('down')
      } else if (down) {
        down = false
        setConnection('back')
        window.setTimeout(() => setConnection(now => now === 'back' ? 'up' : now), 3000)
      }
      timer = window.setTimeout(() => void check(), down ? 3000 : 15000)
    }
    const again = () => void check()
    void check()
    window.addEventListener('online', again)
    window.addEventListener('focus', again)
    return () => {
      ended = true
      window.clearTimeout(timer)
      window.removeEventListener('online', again)
      window.removeEventListener('focus', again)
    }
  }, [])
  const [mcpKeys, setMcpKeys] = useState(false)
  const [systemLog, setSystemLog] = useState(false)
  const [sharedSwitch, setSharedSwitch] = useState(false)
  const [idleStop, setIdleStop] = useState(false)
  const [systemLoad, setSystemLoad] = useState(false)
  const [exportSettings, setExportSettings] = useState(false)
  const [slackWorkspaces, setSlackWorkspaces] = useState(false)
  const [manageKeys, setManageKeys] = useState(false)
  const [billing, setBilling] = useState(false)
  const [googleResult, setGoogleResult] = useState(() => new URLSearchParams(location.search).get('vault') ?? undefined)
  const [vault, setVault] = useState(!!googleResult)
  useEffect(() => {
    if (googleResult) history.replaceState(null, '', location.pathname)
  }, [googleResult])
  const [automations, setAutomations] = useState(false)
  const [downloads, setDownloads] = useState(false)
  // A workspace link names an agent and, optionally, one turn of its conversation.
  const [link, setLink] = useState(() => {
    const query = new URLSearchParams(location.search)
    return { agent: query.get('agent') ?? '', run: query.get('run') ?? undefined }
  })
  const [current, setCurrent] = useState(link.agent)
  useEffect(() => {
    if (agents && link.agent) history.replaceState(null, '', location.pathname)
  }, [agents, link.agent])
  const [create, setCreate] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const refreshTeam = async () => setTeam(await api<Team>('/teamwork'))
  const load = async () => {
    const list = await api<Agent[]>('/agents')
    setAgents(list)
    setCurrent(id => list.some(agent => agent.id === id) ? id : list[0]?.id ?? '')
    void refreshTeam().catch(() => {})
  }
  useEffect(() => { load().catch(error => { if (error.message !== 'Sign in required') setError(error.message) }) }, [])
  const agent = agents?.find(item => item.id === current)
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    setLoading(true)
    try {
      await api('/login', Object.fromEntries(new FormData(event.currentTarget)))
      await load()
    } catch (failure) { setError((failure as Error).message) }
    finally { setLoading(false) }
  }
  // In the desktop app, an OpenBorg in Docker on this computer can be opened with the password from its .env file.
  const [localPassword, setLocalPassword] = useState<{ file: string }>()
  useEffect(() => { if (!agents) void window.openborgDesktop?.localPassword().then(setLocalPassword).catch(() => {}) }, [!agents])
  async function localLogin() {
    setError('')
    setLoading(true)
    try {
      await window.openborgDesktop!.signInLocally()
      await load()
    } catch (failure) { setError((failure as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')) }
    finally { setLoading(false) }
  }
  async function passkeyLogin() {
    setError('')
    setLoading(true)
    try {
      const { options, attempt } = await api<{ options: PublicKeyCredentialRequestOptionsJSON; attempt: string }>('/passkeys/auth/start', {})
      const response = await startAuthentication({ optionsJSON: options })
      await api('/passkeys/auth/finish', { response, attempt })
      await load()
    } catch (failure) { setError((failure as Error).message) }
    finally { setLoading(false) }
  }
  if (!agents) return <main className="login">
    <div className="login-card">
      <Brand />
      <img className="login-mascot" src="/brand/port-mascot.png" alt="Port, the OpenBorg octopus" />
      <h1>Sign in to OpenBorg</h1><p>Your agents. Their computers. Your infrastructure.</p>
      <form onSubmit={login}>
        <label>Owner password<input type="password" name="password" required autoComplete="current-password" aria-describedby="password-hint" /></label>
        <p className="hint" id="password-hint">It is <code>OPENBORG_PASSWORD</code> in the <code>.env</code> file where OpenBorg is installed.</p>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={loading}>{loading ? 'Signing in…' : 'Sign in'}</button>
        {localPassword && <button type="button" disabled={loading} onClick={localLogin}>Use the password from {localPassword.file}</button>}
        {passkeysAvailable && <button type="button" disabled={loading} onClick={passkeyLogin}>Use a passkey</button>}
      </form>
    </div>
  </main>
  return <main className="app">
    <aside className="sidebar" aria-label="OpenBorg navigation">
      <div className="sidebar-brand">
        <Brand />
        <button className="sidebar-menu" aria-expanded={menuOpen} aria-controls="sidebar-content"
          onClick={() => setMenuOpen(open => !open)}>{menuOpen ? 'Close menu' : 'Menu'}</button>
      </div>
      <div id="sidebar-content" className={'sidebar-content' + (menuOpen ? ' expanded' : '')}>
        <nav className="sidebar-primary" aria-label="Workspace">
          <button className={!automations && !vault ? 'selected' : ''} aria-current={!automations && !vault ? 'page' : undefined}
            onClick={() => setMenuOpen(false)}><span aria-hidden="true">▤</span>Agents</button>
          <button className={automations ? 'selected' : ''} onClick={() => setAutomations(true)}><span aria-hidden="true">◷</span>Automations</button>
          <button className={vault ? 'selected' : ''} onClick={() => setVault(true)}><span aria-hidden="true">◇</span>Vault</button>
        </nav>
        <div className="side-label"><h2>Your agents</h2><button onClick={() => setCreate(true)} aria-label="Create agent">+</button></div>
        <span id="agent-working" className="visually-hidden">Working</span>
        <nav className="sidebar-agents" aria-label="Agents">{[
          { id: null, name: '' }, ...(team?.sections ?? []),
        ].map(section => {
          const members = agents.filter(agent => (team?.agents.find(peer => peer.id === agent.id)?.section_id ?? null) === section.id)
          if (!members.length && !section.id) return null
          const rows = members.map(agent => {
              const isWorking = working.has(agent.id)
              return <button className={agent.id === current ? 'selected' : ''} aria-current={agent.id === current ? 'page' : undefined}
                aria-describedby={isWorking ? 'agent-working' : undefined} key={agent.id} onClick={() => { setCurrent(agent.id); setMenuOpen(false) }}>
                <span className={isWorking ? 'avatar avatar-working' : 'avatar'} aria-hidden="true">{agent.name.slice(0, 2).toUpperCase()}</span>
                <span>{agent.name}{team?.coordinator === agent.id && <small className="agent-role">Coordinator</small>}</span>
              </button>
          })
          return <section className="agent-section" key={section.id ?? 'unsectioned'}>
            {section.name ? <details open><summary>{section.name}</summary>{rows}</details> : rows}
          </section>
        })}</nav>
        <div className="sidebar-footer">
          <button className="sidebar-link" onClick={() => settingsDialog.current?.showModal()}>
            <span aria-hidden="true">⚙︎</span>Settings <span className="sidebar-chevron" aria-hidden="true">›</span>
          </button>
          <details ref={accountMenu} className="sidebar-account">
            <summary className="sidebar-link"><span aria-hidden="true">◉</span>Account <span className="sidebar-chevron" aria-hidden="true">⌄</span></summary>
            <div className="sidebar-account-actions">
              <button onClick={() => { if (accountMenu.current) accountMenu.current.open = false; setBilling(true) }}>Billing</button>
              <button onClick={async () => {
                try { await api('/logout', {}); setAgents(undefined); setTeam(undefined); setMenuOpen(false); setError('') }
                catch (failure) { setError((failure as Error).message) }
              }}>Sign out</button>
            </div>
          </details>
          {version && <p className="sidebar-version">OpenBorg {version}</p>}
          {connection !== 'up' && <p className={'connection ' + connection} role="status">
            <span aria-hidden="true" />{connection === 'down' ? 'OpenBorg is not answering. Reconnecting…' : 'Reconnected'}
          </p>}
        </div>
      </div>
    </aside>
    <dialog ref={settingsDialog} aria-labelledby="workspace-settings-title" className="workspace-settings">
      <div className="key-row"><h2 id="workspace-settings-title">Settings</h2>
        <form method="dialog"><button>Close</button></form>
      </div>
      <section aria-label="Workspace settings">
        <h3>Workspace</h3>
        <button aria-labelledby="settings-teamwork" aria-describedby="help-teamwork" onClick={async () => {
          try { await refreshTeam(); settingsDialog.current?.close(); setTeamSettings(true) }
          catch (failure) { setError((failure as Error).message); settingsDialog.current?.close() }
        }}><strong id="settings-teamwork">Teamwork</strong><small id="help-teamwork">Manage agent groups, coordinator, and delegation grants.</small></button>
      </section>
      <section aria-label="Connections">
        <h3>Connections</h3>
        <button aria-labelledby="settings-slack-workspaces" aria-describedby="help-slack-workspaces" onClick={() => { settingsDialog.current?.close(); setSlackWorkspaces(true) }}><strong id="settings-slack-workspaces">Slack workspaces</strong><small id="help-slack-workspaces">Connect a workspace before assigning a channel to an agent.</small></button>
        <button aria-labelledby="settings-mcp-keys" aria-describedby="help-mcp-keys" onClick={() => { settingsDialog.current?.close(); setMcpKeys(true) }}><strong id="settings-mcp-keys">MCP keys</strong><small id="help-mcp-keys">Give external assistants access to selected agents.</small></button>
      </section>
      <section aria-label="Security and data">
        <h3>Security and data</h3>
        <KeySource />
        {passkeysAvailable && <button aria-labelledby="settings-passkeys" aria-describedby="help-passkeys" onClick={() => { settingsDialog.current?.close(); setManageKeys(true) }}><strong id="settings-passkeys">Passkeys</strong><small id="help-passkeys">Set up passwordless sign-in to this instance.</small></button>}
        <button aria-labelledby="settings-export-settings" aria-describedby="help-export-settings" onClick={() => { settingsDialog.current?.close(); setExportSettings(true) }}><strong id="settings-export-settings">Export settings</strong><small id="help-export-settings">Download the installation database.</small></button>
        <button aria-labelledby="settings-shared-folder" aria-describedby="help-shared-folder" onClick={() => { settingsDialog.current?.close(); setSharedSwitch(true) }}><strong id="settings-shared-folder">Shared folder</strong><small id="help-shared-folder">Turn the folder that agents share on or off for all agents.</small></button>
        <button aria-labelledby="settings-system-log" aria-describedby="help-system-log" onClick={() => { settingsDialog.current?.close(); setSystemLog(true) }}><strong id="settings-system-log">System log</strong><small id="help-system-log">See what OpenBorg did and what went wrong.</small></button>
        <button aria-labelledby="settings-system-load" aria-describedby="help-system-load" onClick={() => { settingsDialog.current?.close(); setSystemLoad(true) }}><strong id="settings-system-load">System load</strong><small id="help-system-load">See how much processor and memory each computer uses.</small></button>
        <button aria-labelledby="settings-idle-stop" aria-describedby="help-idle-stop" onClick={() => { settingsDialog.current?.close(); setIdleStop(true) }}><strong id="settings-idle-stop">Idle computers</strong><small id="help-idle-stop">Choose when computers nobody uses stop to free memory.</small></button>
      </section>
      <section aria-label="Apps">
        <h3>Apps</h3>
        <button aria-labelledby="settings-desktop-app" aria-describedby="help-desktop-app" onClick={() => { settingsDialog.current?.close(); setDownloads(true) }}><strong id="settings-desktop-app">Desktop app</strong><small id="help-desktop-app">Install the native client for macOS, Windows, or Linux.</small></button>
      </section>
    </dialog>
    {error && <p className="error" role="alert">{error}</p>}
    {agent ? <Workspace key={agent.id} agent={agent} onDelete={() => {
      const remaining = agents.filter(item => item.id !== agent.id)
      setAgents(remaining)
      setCurrent(remaining[0]?.id ?? '')
      void refreshTeam().catch(() => {})
    }} onUpdate={updated => setAgents(items => items?.map(item => item.id === updated.id ? updated : item))}
      linkedRun={agent.id === link.agent ? link.run : undefined} onLinkedRun={() => setLink({ agent: '', run: undefined })} /> : <div className="welcome">
      <img src="/brand/port-mascot.png" alt="" /><h1>Create your first agent</h1>
      <p>Give an agent its own Linux desktop, a browser, and a workspace.</p>
      <button className="primary" onClick={() => setCreate(true)}>Create agent</button>
    </div>}
    {teamSettings && team && <TeamSettings team={team} request={api} refresh={refreshTeam} close={() => setTeamSettings(false)} />}
    {automations && <Automations agents={agents} close={() => setAutomations(false)} request={api} />}
    {mcpKeys && <McpKeys agents={agents} close={() => setMcpKeys(false)} request={api} />}
    {exportSettings && <StateExport close={() => setExportSettings(false)} />}
    {systemLog && <SystemLog agents={agents} close={() => setSystemLog(false)} request={api} />}
    {sharedSwitch && <SharedFolderSwitch close={() => setSharedSwitch(false)} request={api} />}
    {systemLoad && <SystemLoad close={() => setSystemLoad(false)} request={api} />}
    {idleStop && <IdleStop close={() => setIdleStop(false)} request={api} />}
    {slackWorkspaces && <SlackWorkspaces close={() => setSlackWorkspaces(false)} request={api} />}
    {vault && <Vault close={() => { setVault(false); setGoogleResult(undefined) }} agents={agents} request={api} googleResult={googleResult} />}
    {billing && <Billing close={() => setBilling(false)} />}
    {downloads && <DownloadDesktop close={() => setDownloads(false)} request={api} />}
    {manageKeys && <ManagePasskeys close={() => setManageKeys(false)} />}
    {create && <CreateAgent close={() => setCreate(false)} create={agent => { setAgents(items => [...(items ?? []), agent]); setCurrent(agent.id); setMenuOpen(false); setCreate(false) }} />}
  </main>
}

createRoot(document.getElementById('root')!).render(<App />)
