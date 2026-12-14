import { useEffect, useRef, useState } from 'react'
import { idleChoices, idleChoiceText } from '../control/idle-stop.ts'

type Request = <T>(path: string, data?: unknown) => Promise<T>

// After how long without use the agents' computers stop, so that their memory goes back to the host. On with the
// standard time until the owner turns it off here.
export function IdleStop({ close, request }: { close: () => void; request: Request }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [minutes, setMinutes] = useState<number>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  useEffect(() => {
    dialog.current?.showModal()
    request<{ minutes: number }>('/computer-idle-stop').then(saved => setMinutes(saved.minutes), failure => setError(failure.message))
  }, [])
  return <dialog ref={dialog} onCancel={close} aria-labelledby="idle-stop-title">
    <form className="create-form" onSubmit={async event => {
      event.preventDefault()
      setPending(true)
      setError('')
      try {
        await request('/computer-idle-stop', { minutes: Number(new FormData(event.currentTarget).get('minutes')) })
        close()
      } catch (failure) {
        setError((failure as Error).message)
        setPending(false)
      }
    }}>
      <h2 id="idle-stop-title">Idle computers</h2>
      <p>A computer that nobody uses still holds memory for its desktop and browser. OpenBorg stops it after the time you choose, for all agents. Its files, browser sign-ins and history stay.</p>
      {minutes !== undefined && <label>Stop a computer nobody uses
        <select name="minutes" defaultValue={minutes} disabled={pending} autoFocus>
          {idleChoices(minutes).map(choice => <option key={choice} value={choice}>{idleChoiceText(choice)}</option>)}
        </select>
      </label>}
      {minutes === undefined && !error && <p role="status">Loading…</p>}
      <p>A computer is in use while a task runs on it, while you watch or control its desktop or use its terminal, files or clipboard. A routine, a message from Slack, MCP or another agent starts a stopped computer by itself. To send a task from here, start the computer first.</p>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions"><button type="button" onClick={close}>Cancel</button><button className="primary" disabled={pending || minutes === undefined}>Save</button></div>
    </form>
  </dialog>
}
