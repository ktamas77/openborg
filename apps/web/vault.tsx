import { useEffect, useRef, useState, type FormEvent } from 'react'
import { cloudServices, isCloudKind } from '../control/cloud-kinds.ts'
import { googleServices, isGoogleKind } from '../control/google-kinds.ts'
import { isServiceKind } from '../control/service-kinds.ts'

const labels = {
  github_app: 'GitHub App',
  slack_bot: 'Slack bot',
  digitalocean: cloudServices.digitalocean.name,
  cloudflare: cloudServices.cloudflare.name,
  new_relic: cloudServices.new_relic.name,
  gmail: googleServices.gmail.name,
  google_sheets: googleServices.google_sheets.name,
  google_drive: googleServices.google_drive.name,
  google_calendar: googleServices.google_calendar.name,
  google_analytics: googleServices.google_analytics.name,
  google_adsense: googleServices.google_adsense.name,
  google_search_console: googleServices.google_search_console.name,
  mcp: 'Custom MCP tool',
  api_key: 'API key',
  website_login: 'Website login',
  ssh_key: 'SSH key',
  oauth: 'OAuth credential',
  environment: 'Environment variable',
  secure_note: 'Secure note',
}
type Kind = keyof typeof labels
const sources = { vault: 'OpenBorg Vault', doppler: 'Doppler', openbao: 'OpenBao' } as const
type Source = keyof typeof sources
type MCPTool = { name: string; description?: string; inputSchema: object; outputSchema?: object; fingerprint: string }
type Agent = { id: string; name: string }
type Vault = {
  enabled: boolean
  openbao?: boolean
  googleOAuth?: boolean
  credentials: {
    id: string; name: string; kind: Kind; metadata: { repositories?: string[]; channels?: string[]; resources?: string[]; tool?: string; source?: Source }; revoked_at: string | null; grants: string[]
  }[]
  audit: { id: string; name: string; action: string; detail: string; agent: string; created_at: string }[]
}

export function Vault({ agents, close, request, googleResult }: {
  agents: Agent[]; close: () => void; googleResult?: string; request: <T>(path: string, data?: unknown) => Promise<T>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [vault, setVault] = useState<Vault>()
  const [adding, setAdding] = useState(false)
  const [manualGoogle, setManualGoogle] = useState(false)
  const [sheetWrites, setSheetWrites] = useState(false)
  const [kind, setKind] = useState<Kind>('github_app')
  const [source, setSource] = useState<Source>('vault')
  const [verified, setVerified] = useState(googleResult === 'google-connected' ? 'Google account connected. Grant it to an agent when you’re ready.' : '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(googleResult === 'google-failed' ? 'Google could not connect. Check the app setup and try again.' : '')
  const [mcpTools, setMcpTools] = useState<MCPTool[]>()
  const [selectedMcp, setSelectedMcp] = useState('')
  const cloud = isCloudKind(kind) ? cloudServices[kind] : undefined
  const google = isGoogleKind(kind) ? googleServices[kind] : undefined
  const desktop = /Electron\//i.test(navigator.userAgent)
  const connectGoogle = google && vault?.googleOAuth && !desktop && !manualGoogle
  const tool = mcpTools?.find(item => item.name === selectedMcp)
  const refresh = async () => setVault(await request<Vault>('/vault'))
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
  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const get = (key: string) => String(form.get(key) ?? '')
    const googleResources = () => get('resources').split(/\r?\n/).map(value => value.trim()).filter(Boolean)
    if (connectGoogle) {
      void update(async () => {
        const result = await request<{ url: string }>('/vault/google/start', {
          name: get('name'), kind, resources: googleResources(), allowWrites: kind === 'google_sheets' && sheetWrites, allowModelProcessing: form.has('googleModelConsent'),
        })
        window.location.assign(result.url)
      })
      return
    }
    const reference = source === 'doppler' ? { doppler: {
      token: get('dopplerToken'), project: get('dopplerProject'), config: get('dopplerConfig'), secret: get('dopplerSecret'),
    } } : source === 'openbao' ? { openbao: {
      mount: get('openbaoMount'), path: get('openbaoPath'), field: get('openbaoField'),
    } } : undefined
    const data = kind === 'github_app' ? {
      connection: {
        clientId: get('clientId'), installationId: get('installationId'),
        repositories: get('repositories').split(/[\s,]+/).filter(Boolean),
        ...(reference ?? { privateKey: get('privateKey') }),
      },
    } : kind === 'slack_bot' ? {
      slack: {
        channels: get('channels').split(/[\s,]+/).filter(Boolean), notifications: form.has('notifications'), messages: form.has('messages'),
        ...(reference ?? { token: get('botToken') }),
      },
    } : cloud ? {
      cloud: {
        resources: get('resources').split(/[\s,]+/).filter(Boolean), region: get('region') || 'US',
        ...(reference ?? { token: get('cloudToken') }),
      },
    } : google ? {
      google: {
        clientId: get('googleClientId'), clientSecret: get('googleClientSecret'), refreshToken: get('googleRefreshToken'),
        resources: googleResources(), allowWrites: kind === 'google_sheets' && sheetWrites,
        allowModelProcessing: form.has('googleModelConsent'),
      },
    } : kind === 'mcp' && tool ? {
      mcp: { endpoint: get('mcpEndpoint'), token: get('mcpToken') || undefined, tool: tool.name, fingerprint: tool.fingerprint },
    } : { value: get('value') }
    void update(async () => {
      await request('/vault', { name: get('name'), kind, ...data })
      setMcpTools(undefined)
      setSelectedMcp('')
      setAdding(false)
      setSheetWrites(false)
    })
  }

  return <dialog className="billing" ref={dialog} onCancel={close} aria-labelledby="vault-title">
    <div className="create-form">
      <div className="key-row"><h2 id="vault-title">Vault</h2><button onClick={close}>Close</button></div>
      {error && <p role="alert" className="error">{error}</p>}
      {verified && <p role="status">{verified}</p>}
      {vault ? !vault.enabled ? <p>Set the vault key on your server to enable encrypted credentials.</p> : <>
        <p>Grant agents access to selected resources. Store credentials here or reference a connected secret store.</p>
        {!adding && <div><button className="primary" onClick={() => setAdding(true)}>Add credential</button></div>}
        {adding && <form className="vault-form" onSubmit={add}>
          <label>Name<input name="name" maxLength={80} placeholder="Work GitHub" required /></label>
          <label>Credential type<select aria-label="Credential type" disabled={busy} value={kind} onChange={event => {
            setKind(event.target.value as Kind)
            setManualGoogle(false)
            setSheetWrites(false)
            setMcpTools(undefined)
            setSelectedMcp('')
          }}>
            {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          {kind === 'github_app' && <>
            <label>App client ID<input name="clientId" maxLength={100} required /></label>
            <label>Installation ID<input name="installationId" inputMode="numeric" maxLength={19} required /></label>
            <label>Repositories<textarea name="repositories" placeholder="owner/repository" rows={2} required /></label>
          </>}
          {kind === 'slack_bot' && <>
            <label>Channel IDs<textarea name="channels" placeholder="C0123456789" rows={2} required /></label>
            <label className="checkbox-label"><input type="checkbox" name="notifications" />Allow automation notifications</label>
            <label className="checkbox-label"><input type="checkbox" name="messages" />Allow agent messages with approval</label>
          </>}
          {cloud && <label>{cloud.resource}<textarea name="resources" placeholder={cloud.example} rows={2} required /></label>}
          {google && <>
            <label>{google.resource}<textarea name="resources" placeholder={google.example} rows={2} required /></label>
            <p>Enter one resource per line.</p>
            {kind === 'google_sheets' && <label className="checkbox-label">
              <input type="checkbox" checked={sheetWrites} onChange={event => setSheetWrites(event.target.checked)} />
              Allow updates with approval
            </label>}
            {connectGoogle ? <div><button type="button" onClick={() => setManualGoogle(true)}>Use refresh token</button></div> : <>
              <p>{desktop && vault.googleOAuth ? 'Open this workspace in your browser to connect with Google.' : <>Use a Google client with the <code>{sheetWrites ? 'spreadsheets' : google.scope}</code> scope.</>}</p>
              <label>OAuth client ID<input name="googleClientId" maxLength={230} required /></label>
              <label>OAuth client secret<input type="password" name="googleClientSecret" autoComplete="off" maxLength={500} required /></label>
              <label>Refresh token<input type="password" name="googleRefreshToken" autoComplete="off" maxLength={2500} required /></label>
              {vault.googleOAuth && !desktop && <div><button type="button" onClick={() => setManualGoogle(false)}>Connect with Google instead</button></div>}
            </>}
            <label className="checkbox-label"><input type="checkbox" name="googleModelConsent" required />Allow granted agents’ model providers to process data from these resources for my tasks</label>
          </>}
          {kind === 'new_relic' && <label>Region<select name="region"><option value="US">US</option><option value="EU">EU</option></select></label>}
          {kind === 'mcp' && <>
            <label>Server URL<input type="url" name="mcpEndpoint" maxLength={500} placeholder="https://tools.example.com/mcp" required disabled={busy} onChange={() => setMcpTools(undefined)} /></label>
            <label>Bearer token, if required<input type="password" name="mcpToken" maxLength={4000} autoComplete="off" disabled={busy} onChange={() => setMcpTools(undefined)} /></label>
            <button type="button" disabled={busy} onClick={event => {
              const form = new FormData(event.currentTarget.form!)
              setSelectedMcp('')
              setMcpTools(undefined)
              void update(async () => setMcpTools(await request<MCPTool[]>('/vault/mcp/discover', {
                endpoint: String(form.get('mcpEndpoint') ?? ''), token: form.get('mcpToken') || undefined,
              })))
            }}>Inspect tools</button>
            {mcpTools?.length ? <label>Tool<select value={selectedMcp} onChange={event => setSelectedMcp(event.target.value)} required>
              <option value="">Choose a tool</option>
              {mcpTools.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
            </select></label> : mcpTools && <p>No supported tools were found.</p>}
            {tool && <details open className="mcp-contract"><summary>Tool contract</summary>
              {tool.description && <p>{tool.description}</p>}
              <pre>{JSON.stringify({ input: tool.inputSchema, output: tool.outputSchema }, null, 2)}</pre>
            </details>}
          </>}
          {kind === 'github_app' || kind === 'slack_bot' || cloud ? <>
            <label>Secret source<select aria-label="Secret source" value={source} onChange={event => setSource(event.target.value as Source)}>
              <option value="vault">{sources.vault}</option><option value="doppler">{sources.doppler}</option>
              {vault.openbao && <option value="openbao">{sources.openbao}</option>}
            </select></label>
            {source === 'doppler' ? <>
              <label>Doppler project<input name="dopplerProject" maxLength={100} required /></label>
              <label>Doppler config<input name="dopplerConfig" maxLength={100} required /></label>
              <label>Secret name<input name="dopplerSecret" maxLength={101} required /></label>
              <label>Read-only service token<input type="password" name="dopplerToken" autoComplete="off" maxLength={306} required /></label>
            </> : source === 'openbao' ? <>
              <label>KV mount<input name="openbaoMount" defaultValue="secret" maxLength={100} required /></label>
              <label>Secret path<input name="openbaoPath" placeholder="openborg/github" maxLength={500} required /></label>
              <label>Field<input name="openbaoField" maxLength={100} required /></label>
            </> : kind === 'github_app'
              ? <label>App private key<textarea name="privateKey" rows={4} maxLength={12000} autoComplete="off" spellCheck={false} required /></label>
              : kind === 'slack_bot' ? <label>Slack bot token<input type="password" name="botToken" autoComplete="off" maxLength={404} required /></label>
              : <label>API token<input type="password" name="cloudToken" autoComplete="off" maxLength={500} required /></label>}
          </> : !google && kind !== 'mcp' && <label>Secret value<textarea name="value" rows={4} maxLength={12000} autoComplete="off" spellCheck={false} required /></label>}
          <div className="actions"><button type="button" onClick={() => { setAdding(false); setManualGoogle(false); setSheetWrites(false); setMcpTools(undefined); setSelectedMcp('') }}>Cancel</button><button className="primary" disabled={busy || (kind === 'mcp' && !tool)}>{connectGoogle ? 'Connect Google' : 'Save credential'}</button></div>
        </form>}
        {vault.credentials.length ? <ul className="vault-records">{vault.credentials.map(item => <li key={item.id}>
          <div className="key-row">
            <div><h3>{item.name}</h3><p>{labels[item.kind]}{item.metadata.source && item.metadata.source !== 'vault' ? ' · ' + sources[item.metadata.source] : ''}</p></div>
            {item.revoked_at ? <span className="chip">Revoked</span> :
              <button disabled={busy} onClick={() => {
                if (confirm('Revoke ' + item.name + '?')) void update(async () => { await request('/vault/' + item.id + '/revoke', {}) })
              }}>Revoke credential</button>}
          </div>
          {item.metadata.repositories?.length ? <p>{item.metadata.repositories.join(', ')}</p> : null}
          {item.metadata.channels?.length ? <p>{item.metadata.channels.join(', ')}</p> : null}
          {item.metadata.resources?.length ? <p>{item.metadata.resources.join(', ')}</p> : null}
          {item.metadata.tool && <p>{item.metadata.tool}</p>}
          {(item.kind === 'github_app' || item.kind === 'slack_bot' || isServiceKind(item.kind)) && !item.revoked_at && <div><button disabled={busy} onClick={() => {
            setVerified('')
            void update(async () => {
              await request('/vault/' + item.id + '/test', {})
              setVerified(item.name + (item.kind === 'slack_bot' ? ' authenticated.' : ' connected.'))
            })
          }}>Test connection</button></div>}
          {!item.revoked_at && <details>
            <summary>Agent access{item.grants.length ? ' · ' + item.grants.length : ''}</summary>
            {agents.length ? agents.map(agent => {
              const allowed = item.grants.includes(agent.id)
              return <div className="key-row" key={agent.id}><span>{agent.name}</span><button disabled={busy}
                aria-label={(allowed ? 'Remove access for ' : 'Grant access to ') + agent.name} onClick={() => update(async () => {
                  await request('/vault/' + item.id + '/grants', { agent: agent.id, allow: !allowed })
                })}>{allowed ? 'Remove access' : 'Grant access'}</button></div>
            }) : <p>Create an agent to grant access.</p>}
          </details>}
        </li>)}</ul> : <p>No credentials saved.</p>}
        {vault.audit.length > 0 && <details>
          <summary>Recent activity</summary>
          <ul className="vault-records">{vault.audit.map(event => <li key={event.id}>
            <span>{event.name} · {event.action.replaceAll('_', ' ')}{event.agent ? ' · ' + event.agent : ''}</span>
            <p>{new Date(event.created_at).toLocaleString()}{event.detail ? ' · ' + event.detail : ''}</p>
          </li>)}</ul>
        </details>}
      </> : <p role="status">Loading vault…</p>}
    </div>
  </dialog>
}
