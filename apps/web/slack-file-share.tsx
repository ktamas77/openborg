import { useEffect, useRef, useState } from 'react'

type Request = <T>(path: string, data?: unknown) => Promise<T>
type Preview = { name: string; digest: string; size: number; channel: string }

export function SlackFileShare({ agent, run, close, request }: { agent: string; run: string; close: () => void; request: Request }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [files, setFiles] = useState<string[]>()
  const [preview, setPreview] = useState<Preview>()
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [pending, setPending] = useState(false)
  const base = '/agents/' + agent
  const path = base + '/runs/' + run + '/slack-file'
  useEffect(() => {
    dialog.current?.showModal()
    void request<{ files: string[] }>(base + '/files').then(result => setFiles(result.files)).catch(failure => setError(failure.message))
  }, [base, request])
  return <dialog ref={dialog} onCancel={close} aria-labelledby="share-slack-file-title">
    <form className="create-form" onSubmit={async event => {
      event.preventDefault()
      const name = new FormData(event.currentTarget).get('name')
      setError('')
      setStatus('')
      setPending(true)
      try {
        if (!preview) setPreview(await request<Preview>(path, { name }))
        else setStatus((await request<{ status: string }>(path, { name: preview.name, digest: preview.digest })).status)
      } catch (failure) {
        setPreview(undefined)
        setError((failure as Error).message)
      } finally { setPending(false) }
    }}>
      <h2 id="share-slack-file-title">Share a file in Slack</h2>
      {!files && !error && <p role="status">Loading workspace files…</p>}
      {files?.length === 0 && <p>There are no workspace files to share.</p>}
      {!!files?.length && !preview && <label>Workspace file<select name="name" required>
        {files.map(file => <option key={file} value={file}>{file}</option>)}
      </select></label>}
      {preview && <p>Share <strong>{preview.name}</strong> ({preview.size.toLocaleString()} bytes) in this run’s Slack thread in channel {preview.channel}.</p>}
      {status === 'sent' && <p role="status">Slack confirmed the file was shared.</p>}
      {status === 'failed' && <p role="status">Slack couldn’t share the file. You can retry.</p>}
      {status === 'uncertain' && <p role="status">Slack did not confirm sharing. Check this thread for the file.</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions">
        <button type="button" disabled={pending} onClick={close}>Close</button>
        {!!files?.length && (!status || status === 'failed') &&
          <button className="primary" disabled={pending}>{status === 'failed' ? 'Retry share' : preview ? 'Share file' : 'Review file'}</button>}
      </div>
    </form>
  </dialog>
}
