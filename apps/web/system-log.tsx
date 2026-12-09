import { useEffect, useRef, useState } from 'react'
import type { LogEntry } from '../control/system-log.ts'

type Page = { entries: LogEntry[]; more: boolean }
const fixed = new Set(['time', 'service', 'level', 'event', 'message', 'reason'])
const levels = { info: '', warn: 'Warning', error: 'Error' }

export function SystemLog({ agents, close, request }: {
  agents: { id: string; name: string }[]; close: () => void; request: <T>(path: string) => Promise<T>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [filter, setFilter] = useState({ query: '', agent: '', problems: '' })
  const [page, setPage] = useState<Page>()
  const [error, setError] = useState('')
  // Counts the searches, so an answer to an earlier one is dropped.
  const search = useRef(0)
  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    const asked = ++search.current
    request<Page>('/system-log?' + new URLSearchParams(filter)).then(result => {
      if (asked !== search.current) return
      setPage(result)
      setError('')
    }).catch((failure: Error) => { if (asked === search.current) setError(failure.message) })
  }, [request, filter])

  async function older() {
    const asked = search.current
    try {
      const next = await request<Page>('/system-log?' + new URLSearchParams({ ...filter, before: page!.entries.at(-1)!.time }))
      if (asked === search.current) setPage(current => ({ entries: [...current!.entries, ...next.entries], more: next.more }))
    } catch (failure) {
      if (asked === search.current) setError((failure as Error).message)
    }
  }

  return <dialog className="system-log" ref={dialog} onCancel={close} aria-labelledby="system-log-title">
    <div className="create-form">
      <div className="key-row"><h2 id="system-log-title">System log</h2><button onClick={close}>Close</button></div>
      <form className="log-filters" role="search" onSubmit={event => {
        event.preventDefault()
        const form = new FormData(event.currentTarget)
        setFilter({ query: String(form.get('query')).trim(), agent: String(form.get('agent')), problems: form.get('problems') ? '1' : '' })
      }}>
        <label>Search<input type="search" name="query" maxLength={200} placeholder="An event or part of a message" /></label>
        <label>Agent<select name="agent"><option value="">All agents</option>{agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select></label>
        <label className="checkbox-label"><input type="checkbox" name="problems" />Problems only</label>
        <button type="submit">Search</button>
      </form>
      {error ? <p role="alert" className="error">{error}</p> : !page ? <p role="status">Loading the log…</p> : !page.entries.length
        ? <p role="status">{filter.query || filter.agent || filter.problems ? 'No entries match.' : 'Nothing has been recorded yet.'}</p>
        : <>
          <ol className="log-entries" aria-label="Log entries, newest first">{page.entries.map((entry, index) => <li key={entry.time + index}>
            <time dateTime={entry.time}>{new Date(entry.time).toLocaleString()}</time>
            <div>
              <p>{levels[entry.level] && <b className={entry.level === 'error' ? 'error' : undefined}>{levels[entry.level]} · </b>}<strong>{entry.event}</strong></p>
              {(entry.message || entry.reason) && <p>{entry.message || entry.reason}</p>}
              <small>{[entry.service, ...Object.entries(entry).filter(([key]) => !fixed.has(key)).map(([key, value]) =>
                key + ' ' + (key === 'agent' ? agents.find(agent => agent.id === value)?.name ?? value : value))].join(' · ')}</small>
            </div>
          </li>)}</ol>
          {page.more && <button onClick={older}>Show older</button>}
        </>}
      <p className="log-note">OpenBorg keeps 14 days of entries in its <code>logs</code> volume. <code>docker compose logs</code> prints the same lines.</p>
    </div>
  </dialog>
}
