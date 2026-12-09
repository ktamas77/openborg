import { useEffect, useRef, useState } from 'react'

type Key = { id: string; name: string; agents: string[] | null; scopes: string[]; templates: string[] }
type Template = { id: string; name: string; model: string }
type Issued = { token: string; endpoint: string }
type Agent = { id: string; name: string }
type Request = <T>(path: string, data?: unknown) => Promise<T>

export function McpKeys({ agents, close, request }: { agents: Agent[]; close: () => void; request: Request }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [settings, setSettings] = useState<{ keys: Key[]; templates: Template[] }>()
  const [scope, setScope] = useState<'one' | 'selected' | 'all'>('one')
  const [issued, setIssued] = useState<Issued>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const path = '/settings/mcp'
  const refresh = async () => setSettings(await request<typeof settings>(path))
  useEffect(() => {
    dialog.current?.showModal()
    void refresh().catch(failure => setError(failure.message))
  }, [])
  async function update(operation: () => Promise<void>) {
    setPending(true)
    setError('')
    try { await operation(); await refresh() }
    catch (failure) { setError((failure as Error).message) }
    finally { setPending(false) }
  }
  return <dialog ref={dialog} onCancel={close} aria-labelledby="mcp-key-title">
    <div className="create-form">
      <h2 id="mcp-key-title">MCP keys</h2>
      {issued && <div className="approval">
        <p>Copy this key now. It is shown once.</p>
        <label>MCP endpoint<input readOnly value={issued.endpoint} /></label>
        <label>Bearer key<input readOnly value={issued.token} /></label>
      </div>}
      {settings?.keys.map(key => <section key={key.id}>
        <strong>{key.name}</strong>
        <p>{key.agents ? key.agents.map(id => agents.find(agent => agent.id === id)?.name ?? id).join(', ') || 'No remaining agents' : 'All agents, including future agents'}</p>
        <small>{['Read', ...key.scopes.map(permission => permission[0].toUpperCase() + permission.slice(1))].join(' · ')}</small>
        {!!key.templates.length && <p>Creation templates · {key.templates.map(id => settings.templates.find(item => item.id === id)?.name ?? 'Revoked').join(', ')}</p>}
        <div className="actions"><button type="button" disabled={pending} onClick={() => {
          if (confirm('Revoke ' + key.name + '?')) void update(async () => { await request(path + '/' + key.id + '/revoke', {}) })
        }}>Revoke</button></div>
      </section>)}
      <form className="create-form" onSubmit={event => {
        event.preventDefault()
        const form = event.currentTarget
        const data = new FormData(form)
        const selected = scope === 'all' ? null : data.getAll('agent').filter(Boolean)
        if (selected && !selected.length) { setError('Choose at least one agent'); return }
        void update(async () => {
          setIssued(await request<Issued>(path, { name: data.get('name'), agents: selected, scopes: data.getAll('permissions'), templates: data.getAll('templates') }))
          form.reset()
          setScope('one')
        })
      }}>
        <label>Key name<input name="name" placeholder="Local assistant" maxLength={80} required /></label>
        <label>Agent access<select value={scope} onChange={event => setScope(event.target.value as typeof scope)}>
          <option value="one">One agent</option><option value="selected">Selected agents</option><option value="all">All agents</option>
        </select></label>
        {scope === 'one' && <label>Agent<select name="agent" required>
          <option value="">Choose agent</option>
          {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select></label>}
        {scope === 'selected' && <fieldset>
          <legend>Choose agents</legend>
          {agents.map(agent => <label key={agent.id}><input type="checkbox" name="agent" value={agent.id} />{agent.name}</label>)}
        </fieldset>}
        {scope === 'all' && <p>Applies to existing and future agents.</p>}
        <fieldset>
          <legend>Permissions</legend>
          <label><input type="checkbox" checked disabled />Read conversation</label>
          <label><input type="checkbox" checked disabled />Read system load</label>
          <label><input type="checkbox" name="permissions" value="chat" />Send messages</label>
          <label><input type="checkbox" name="permissions" value="delete" />Delete agents permanently</label>
          <label><input type="checkbox" name="permissions" value="rename" />Rename agents</label>
          <label><input type="checkbox" name="permissions" value="cancel" />Cancel runs</label>
          <label><input type="checkbox" name="permissions" value="computer" />Start and stop computers and choose their memory</label>
          <label><input type="checkbox" name="permissions" value="clipboard" />Read and write desktop clipboards</label>
          <label><input type="checkbox" name="permissions" value="work" />Pause and resume work</label>
          <label><input type="checkbox" name="permissions" value="history" />Read routine history</label>
          {scope === 'all' && <label><input type="checkbox" name="permissions" value="shared" />Turn the shared folder on and off</label>}
        </fieldset>
        {scope === 'all' && !!settings?.templates.length && <fieldset>
          <legend>Create agents from templates</legend>
          {settings.templates.map(template => <label key={template.id}>
            <input type="checkbox" name="templates" value={template.id} />{template.name}
          </label>)}
        </fieldset>}
        <div className="actions"><button className="primary" disabled={pending}>Generate key</button></div>
      </form>
      {!!agents.length && <details>
        <summary>Manage agent templates</summary>
        <p>Save an agent’s provider, model, instructions, and resolution for new agents.</p>
        {settings?.templates.map(template => <div key={template.id} className="actions">
          <span>{template.name} · {template.model}</span>
          <button type="button" disabled={pending} onClick={() => {
            if (confirm('Revoke the ' + template.name + ' template?')) void update(async () => { await request(path + '/templates/' + template.id + '/revoke', {}) })
          }}>Revoke template</button>
        </div>)}
        <form className="create-form" onSubmit={event => {
          event.preventDefault()
          const form = event.currentTarget
          const data = new FormData(form)
          void update(async () => {
            await request(path + '/templates', { name: data.get('templateName'), agent: data.get('sourceAgent') })
            form.reset()
          })
        }}>
          <label>Template name<input name="templateName" maxLength={80} required /></label>
          <label>Copy settings from<select name="sourceAgent" required>
            <option value="">Choose agent</option>
            {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select></label>
          <div className="actions"><button disabled={pending}>Approve template</button></div>
        </form>
      </details>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions"><button onClick={close}>Close</button></div>
    </div>
  </dialog>
}
