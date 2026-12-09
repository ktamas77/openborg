import { useEffect, useRef, useState } from 'react'

export type SharedAccess = 'off' | 'read' | 'write'
const choices: { access: SharedAccess; label: string }[] = [
  { access: 'off', label: 'No access' },
  { access: 'read', label: 'Can read' },
  { access: 'write', label: 'Can read and change' },
]

type Request = <T>(path: string, data?: unknown) => Promise<T>

// One folder of the installation that every agent computer can read, unless the owner turns it off for all agents here.
// Docker cannot take a folder out of a running computer, so the switch holds for tasks that start afterwards.
export function SharedFolderSwitch({ close, request }: { close: () => void; request: Request }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [enabled, setEnabled] = useState<boolean>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  useEffect(() => {
    dialog.current?.showModal()
    request<{ enabled: boolean }>('/shared-folder').then(saved => setEnabled(saved.enabled), failure => setError(failure.message))
  }, [])
  return <dialog ref={dialog} onCancel={close} aria-labelledby="shared-switch-title">
    <form className="create-form" onSubmit={async event => {
      event.preventDefault()
      setPending(true)
      setError('')
      try {
        await request('/shared-folder', { enabled: new FormData(event.currentTarget).has('enabled') })
        close()
      } catch (failure) {
        setError((failure as Error).message)
        setPending(false)
      }
    }}>
      <h2 id="shared-switch-title">Shared folder</h2>
      <p>The shared folder is one folder for all agents, at <code>/shared</code> in each computer. Put a file there once with <strong>Files</strong> and every agent has it. Each agent can read the folder. Under <strong>Agent settings → Shared folder</strong> you choose which agents may also change it and which have no access.</p>
      {enabled !== undefined && <label className="checkbox-label"><input type="checkbox" name="enabled" defaultChecked={enabled} disabled={pending} autoFocus />Agents can use the shared folder</label>}
      {enabled === undefined && !error && <p role="status">Loading…</p>}
      <p>Turning it off takes the folder from every agent and keeps its files. It holds for every task that starts afterwards. A computer that is running keeps the folder until it restarts: OpenBorg restarts it before its next routine or message from Slack, MCP, or another agent, and a task you send asks you to restart it first. A computer that is running when you turn the folder on gets it at its next start.</p>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions"><button type="button" onClick={close}>Cancel</button><button className="primary" disabled={pending || enabled === undefined}>Save</button></div>
    </form>
  </dialog>
}

// What one agent may do in the shared folder. A computer gets the folder when it starts, so the choice can change
// only while the computer is stopped.
export function SharedFolder({ agent, canChange, close, request }: {
  agent: { id: string; name: string }; canChange: boolean; close: () => void; request: Request
}) {
  const path = '/agents/' + agent.id + '/shared-folder'
  const dialog = useRef<HTMLDialogElement>(null)
  const [access, setAccess] = useState<SharedAccess>()
  const [enabled, setEnabled] = useState(true)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  useEffect(() => {
    dialog.current?.showModal()
    request<{ access: SharedAccess; enabled: boolean }>(path).then(saved => {
      setAccess(saved.access)
      setEnabled(saved.enabled)
    }, failure => setError(failure.message))
  }, [path])
  return <dialog ref={dialog} onCancel={close} aria-labelledby="shared-folder-title">
    <form className="create-form" onSubmit={async event => {
      event.preventDefault()
      setPending(true)
      setError('')
      try {
        await request(path, { access: new FormData(event.currentTarget).get('access') })
        close()
      } catch (failure) {
        setError((failure as Error).message)
        setPending(false)
      }
    }}>
      <h2 id="shared-folder-title">Shared folder</h2>
      <p>The shared folder is one folder for all agents. It is at <code>/shared</code> in the computer, and <strong>Files</strong> can upload to it. Put a file there once and every agent with access has it.</p>
      <p>New agents can read and change it. An agent that can change the folder can also change what the other agents read there, so make an agent that reads the web or untrusted files read-only, or take the folder from it.</p>
      {access && <label>{agent.name}<select name="access" defaultValue={access} disabled={!canChange || pending} autoFocus>
        {choices.map(choice => <option key={choice.access} value={choice.access}>{choice.label}</option>)}
      </select></label>}
      {!access && !error && <p role="status">Loading…</p>}
      {!enabled && <p role="status">The shared folder is turned off for all agents, so this agent does not have it. This choice applies when you turn the folder on under <strong>Settings → Shared folder</strong>.</p>}
      {!canChange && <p>Stop the computer and wait for its tasks to finish before changing this.</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions"><button type="button" onClick={close}>Cancel</button><button className="primary" disabled={pending || !access || !canChange}>Save</button></div>
    </form>
  </dialog>
}
