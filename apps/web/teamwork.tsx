import { useEffect, useRef, useState } from 'react'

type TeamRequest = <T>(path: string, data?: unknown) => Promise<T>
type Peer = { id: string; name: string; section_id: string | null }
type Grant = { sender: string; recipient: string; message: boolean; delegate: boolean }
export type Team = {
  sections: { id: string; name: string }[]
  agents: Peer[]
  coordinator: string | null
  grants: Grant[]
}

export function TeamSettings({ team, request, refresh, close }: {
  team: Team; request: TeamRequest; refresh: () => Promise<void>; close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState('')
  const [sender, setSender] = useState('')
  const [recipient, setRecipient] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const grant = team.grants.find(item => item.sender === sender && item.recipient === recipient)
  useEffect(() => { dialog.current?.showModal() }, [])

  async function save(change: object) {
    setPending(true)
    setError('')
    try { await request('/teamwork', change); await refresh() }
    catch (failure) { setError((failure as Error).message) }
    finally { setPending(false) }
  }

  return <dialog ref={dialog} onCancel={close} aria-labelledby="teamwork-title">
    <div className="create-form">
      <h2 id="teamwork-title">Teamwork</h2>
      <label>Coordinator<select aria-label="Coordinator" disabled={pending} value={team.coordinator ?? ''}
        onChange={event => void save({ action: 'coordinator', agent: event.target.value || null })}>
        <option value="">None</option>
        {team.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
      </select></label>
      <p>The coordinator uses the grants you set below.</p>
      <form className="create-form" onSubmit={async event => {
        event.preventDefault()
        await save({ action: 'section', name })
      }}>
        <label>Section name<input maxLength={60} value={name} onChange={event => setName(event.target.value)} required /></label>
        <button disabled={pending || !name.trim()}>Add section</button>
      </form>
      {team.sections.map((section, index) => <div className="key-row" key={section.id}>
        <span>{section.name}</span>
        <button disabled={pending || index === 0} aria-label={'Move ' + section.name + ' up'}
          onClick={() => void save({ action: 'move', section: section.id, direction: 'up' })}>↑</button>
        <button disabled={pending || index === team.sections.length - 1} aria-label={'Move ' + section.name + ' down'}
          onClick={() => void save({ action: 'move', section: section.id, direction: 'down' })}>↓</button>
      </div>)}
      {team.sections.length > 0 && team.agents.map(agent => <label key={agent.id}>{agent.name} section
        <select aria-label={agent.name + ' section'} disabled={pending} value={agent.section_id ?? ''}
          onChange={event => void save({ action: 'assign', agent: agent.id, section: event.target.value || null })}>
          <option value="">Unsectioned</option>
          {team.sections.map(section => <option key={section.id} value={section.id}>{section.name}</option>)}
        </select>
      </label>)}
      {team.agents.length > 1 && <fieldset className="create-form">
        <legend>Agent permissions</legend>
        <label>From<select aria-label="From" value={sender} disabled={pending} onChange={event => {
          setSender(event.target.value)
          if (event.target.value === recipient) setRecipient('')
        }}>
          <option value="">Choose an agent</option>
          {team.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select></label>
        <label>To<select aria-label="To" value={recipient} disabled={pending || !sender} onChange={event => setRecipient(event.target.value)}>
          <option value="">Choose an agent</option>
          {team.agents.filter(agent => agent.id !== sender).map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select></label>
        <label className="checkbox-label"><input type="checkbox" disabled={pending || !sender || !recipient} checked={grant?.message ?? false}
          onChange={event => void save({ action: 'grant', sender, recipient, message: event.target.checked, delegate: grant?.delegate ?? false })} /> Send messages</label>
        <label className="checkbox-label"><input type="checkbox" disabled={pending || !sender || !recipient} checked={grant?.delegate ?? false}
          onChange={event => void save({ action: 'grant', sender, recipient, message: grant?.message ?? false, delegate: event.target.checked })} /> Delegate tasks</label>
      </fieldset>}
      {error && <p className="problem" role="alert">{error}</p>}
      <div className="actions"><button type="button" onClick={close}>Close</button></div>
    </div>
  </dialog>
}

type Exchange = {
  id: string; kind: 'message' | 'delegate'; sender_name: string; recipient_name: string
  content: string; status: string | null; output: string | null; created_at: string
}

export function TeamInbox({ agent, request, close }: { agent: string; request: TeamRequest; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [items, setItems] = useState<Exchange[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    dialog.current?.showModal()
    let closed = false
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const activity = await request<Exchange[]>('/teamwork/' + agent)
        if (!closed) { setItems(activity); setError('') }
      } catch (failure) {
        if (!closed) setError((failure as Error).message)
      } finally {
        if (!closed) timer = setTimeout(load, 2000)
      }
    }
    void load()
    return () => { closed = true; clearTimeout(timer) }
  }, [agent, request])

  return <dialog ref={dialog} onCancel={close} aria-labelledby="team-inbox-title">
    <div className="create-form">
      <h2 id="team-inbox-title">Team inbox</h2>
      {error && <p className="problem" role="alert">{error}</p>}
      {items?.length === 0 && <p>Messages and delegated tasks appear here.</p>}
      {items?.map(item => <article className="run" key={item.id}>
        <strong>{item.sender_name} → {item.recipient_name}</strong>
        <small>{item.kind === 'delegate' ? 'Task · ' + item.status : 'Message'} · {new Date(item.created_at).toLocaleString()}</small>
        <p>{item.content}</p>
        {item.output && <p>{item.output}</p>}
      </article>)}
      <div className="actions"><button type="button" onClick={close}>Close</button></div>
    </div>
  </dialog>
}
