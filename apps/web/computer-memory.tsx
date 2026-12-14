import { useEffect, useRef, useState } from 'react'
import { memoryChoices, size } from '../control/computer-usage.ts'

type Request = <T>(path: string, data?: unknown) => Promise<T>
// The megabytes chosen for this agent, or null for what every computer gets, that amount, and what Docker has.
// budget is what all running computers may have together, when the operator set it.
type Memory = { megabytes: number | null; standard: number; host: number; budget?: number }
const megabyte = 2 ** 20

// How much memory one agent's computer gets, for an agent whose sites need more than the others'. Docker gives a
// running computer more at once, so the owner who sees one almost full does not have to restart it.
export function ComputerMemory({ agent, close, request }: { agent: { id: string; name: string }; close: () => void; request: Request }) {
  const path = '/agents/' + agent.id + '/memory'
  const dialog = useRef<HTMLDialogElement>(null)
  const [memory, setMemory] = useState<Memory>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  useEffect(() => {
    dialog.current?.showModal()
    request<Memory>(path).then(setMemory, failure => setError(failure.message))
  }, [path])
  return <dialog ref={dialog} onCancel={close} aria-labelledby="computer-memory-title">
    <form className="create-form" onSubmit={async event => {
      event.preventDefault()
      const chosen = new FormData(event.currentTarget).get('megabytes')
      setPending(true)
      setError('')
      try {
        await request(path, { megabytes: chosen ? Number(chosen) : null })
        close()
      } catch (failure) {
        setError((failure as Error).message)
        setPending(false)
      }
    }}>
      <h2 id="computer-memory-title">Computer memory</h2>
      <p>A computer whose memory fills up starts again, and the pages open in it are gone. A site with large pages can need 3 GB or more.</p>
      {memory && <label>{agent.name}<select name="megabytes" defaultValue={memory.megabytes ?? ''} disabled={pending} autoFocus>
        <option value="">Server default ({size(memory.standard * megabyte)})</option>
        {memoryChoices(memory.megabytes, Math.min(memory.host, memory.budget ?? Infinity)).map(amount => <option key={amount} value={amount}>{size(amount * megabyte)}</option>)}
      </select></label>}
      {!memory && !error && <p role="status">Loading…</p>}
      {memory && <p>More memory reaches a running computer at once. Less applies when the computer next starts. Docker has {size(memory.host * megabyte)} for everything OpenBorg runs, and running computers share it{memory.budget ? <>, up to {size(memory.budget * megabyte)} together</> : ''}.</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions"><button type="button" onClick={close}>Cancel</button><button className="primary" disabled={pending || !memory}>Save</button></div>
    </form>
  </dialog>
}
