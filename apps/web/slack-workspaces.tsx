import { useEffect, useRef, useState } from 'react'

type Workspace = { id: string; name: string; team_id: string; available: boolean }
type Settings = { workspaces: Workspace[]; credentials: { id: string; name: string }[]; enabled: boolean }
type Request = <T>(path: string, data?: unknown) => Promise<T>

export function SlackWorkspaces({ close, request }: { close: () => void; request: Request }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [settings, setSettings] = useState<Settings>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const path = '/settings/slack'
  const refresh = async () => setSettings(await request<Settings>(path))
  useEffect(() => {
    dialog.current?.showModal()
    void refresh().catch(failure => setError(failure.message))
  }, [])
  async function update(operation: () => Promise<unknown>) {
    setPending(true)
    setError('')
    try { await operation(); await refresh() }
    catch (failure) { setError((failure as Error).message) }
    finally { setPending(false) }
  }
  return <dialog ref={dialog} onCancel={close} aria-labelledby="slack-workspaces-title">
    <div className="create-form">
      <h2 id="slack-workspaces-title">Slack workspaces</h2>
      {!settings && !error && <p role="status">Loading workspaces…</p>}
      {settings?.workspaces.map(workspace => <section key={workspace.id}>
        <strong>{workspace.name}</strong> <small>{workspace.team_id}</small>
        {!workspace.available && <p>The bot credential was revoked.</p>}
        <label>Slack Events URL<input readOnly value={location.origin + '/api/slack/events/' + workspace.id} /></label>
        <div className="actions"><button type="button" disabled={pending} onClick={() => {
          if (confirm('Disconnect ' + workspace.name + ' and its agents?')) void update(() => request(path + '/' + workspace.id + '/disconnect', {}))
        }}>Disconnect</button></div>
      </section>)}
      {settings && !settings.enabled && <p>Enable the encrypted vault before adding a workspace.</p>}
      {settings?.enabled && !settings.credentials.length && <p>Add a Slack bot credential in Vault first.</p>}
      {!!settings?.credentials.length && <form className="create-form" onSubmit={event => {
        event.preventDefault()
        const form = event.currentTarget
        const values = Object.fromEntries(new FormData(form))
        void update(async () => { await request(path, values); form.reset() })
      }}>
        <label>Workspace name<input name="name" maxLength={80} required /></label>
        <label>Bot credential<select name="credential" required>
          {settings.credentials.map(credential => <option key={credential.id} value={credential.id}>{credential.name}</option>)}
        </select></label>
        <label>Slack signing secret<input name="secret" type="password" autoComplete="off" minLength={24} maxLength={256} required /></label>
        <div className="actions"><button className="primary" disabled={pending}>Add workspace</button></div>
      </form>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions"><button type="button" onClick={close}>Close</button></div>
    </div>
  </dialog>
}
