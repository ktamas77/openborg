import { useEffect, useRef } from 'react'

export function StateExport({ close, agent, canExport = true }: {
  close: () => void; agent?: { id: string; name: string }; canExport?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current?.showModal() }, [])
  const path = agent ? '/api/agents/' + agent.id + '/export' : '/api/settings/export'
  return <dialog ref={dialog} onCancel={close} aria-labelledby="export-state-title">
    <div className="create-form">
      <h2 id="export-state-title">{agent ? 'Export agent' : 'Export settings'}</h2>
      {agent
        ? <p>Download {agent.name}’s settings, timeline, schedules, files, and desktop home. The archive can contain active browser sign-ins.</p>
        : <p>Download the installation database, including global settings, account state, and encrypted vault records. Export agent computers separately. Keep the server’s vault key with your recovery credentials.</p>}
      {canExport ? <p>The download starts when the archive is ready. Store it somewhere private.</p>
        : <p>Finish or cancel the current run and stop the computer before downloading.</p>}
      <div className="actions"><button onClick={close}>Close</button><button className="primary" disabled={!canExport}
        onClick={() => location.assign(path)}>Download .tar.gz</button></div>
    </div>
  </dialog>
}
