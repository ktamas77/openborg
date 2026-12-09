import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { SharedAccess } from './shared-folder.tsx'

export function Files({ agentId, close, request }: {
  agentId: string; close: () => void; request: <T>(path: string, data?: unknown) => Promise<T>
}) {
  const path = '/agents/' + agentId + '/files'
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [files, setFiles] = useState<string[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  // The agent's own workspace, or the folder the owner shares between agents when this agent has it.
  const [shared, setShared] = useState<SharedAccess>('off')
  const [folder, setFolder] = useState<'workspace' | 'shared'>('workspace')
  const query = folder === 'shared' ? '?folder=shared' : ''
  const readOnly = folder === 'shared' && shared !== 'write'

  async function refresh() {
    setFiles((await request<{ files: string[] }>(path + query)).files)
  }
  useEffect(() => {
    dialog.current?.showModal()
    request<{ access: SharedAccess; enabled: boolean }>('/agents/' + agentId + '/shared-folder').then(saved => setShared(saved.enabled ? saved.access : 'off'), () => {})
  }, [agentId])
  useEffect(() => {
    setFiles(undefined)
    setError('')
    setStatus('')
    refresh().catch(failure => setError(failure.message))
  }, [agentId, folder])

  async function upload(event: FormEvent) {
    event.preventDefault()
    const file = input.current?.files?.[0]
    if (!file) return
    setError('')
    setStatus('')
    if (file.size > 4 * 1024 * 1024) { setError('Choose a file up to 4 MiB.'); return }
    setBusy(true)
    try {
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result).split(',', 2)[1])
        reader.onerror = () => reject(new Error('Could not read the selected file'))
        reader.readAsDataURL(file)
      })
      await request(path, { name: file.name, data, folder })
      if (input.current) input.current.value = ''
      setStatus(file.name + ' uploaded.')
      await refresh()
    } catch (failure) {
      setError((failure as Error).message)
    } finally { setBusy(false) }
  }

  return <dialog className="billing" ref={dialog} onCancel={close} aria-labelledby="files-title">
    <div className="create-form">
      <div className="key-row"><h2 id="files-title">Workspace files</h2><button onClick={close}>Close</button></div>
      {error && <p className="error" role="alert">{error}</p>}
      {status && <p role="status">{status}</p>}
      {shared !== 'off' && <label>Folder<select value={folder} onChange={event => setFolder(event.target.value as typeof folder)}>
        <option value="workspace">This agent’s workspace</option>
        <option value="shared">Shared folder</option>
      </select></label>}
      {files ? <>
        {readOnly ? <p>This agent can read the shared folder but not change it. To upload here, let an agent change the folder under <strong>Agent settings → Shared folder</strong>.</p> : <form className="vault-form" onSubmit={upload}>
          <label>File to upload<input ref={input} type="file" required disabled={busy} /></label>
          <div className="actions"><button className="primary" disabled={busy}>Upload file</button></div>
        </form>}
        {files.length ? <ul className="vault-records">
          {files.map(name => <li className="key-row" key={name}>
            <span>{name}</span><a href={'/api' + path + '/' + encodeURIComponent(name) + query} download={name} aria-label={'Download ' + name}>Download</a>
          </li>)}
        </ul> : <p>{folder === 'shared' ? 'The shared folder has no files at its top level.' : 'The workspace has no files at its top level.'}</p>}
      </> : !error && <p role="status">Loading files…</p>}
    </div>
  </dialog>
}
