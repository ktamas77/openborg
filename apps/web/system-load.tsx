import { useEffect, useRef, useState } from 'react'
import { memoryText, nearlyFull, processorText, size, type Usage as Measured } from '../control/computer-usage.ts'

// A container that stopped between being listed and being read has no figures.
type Usage = Partial<Measured>

type Load = {
  host: { cpus: number; memory: number; budget?: number }
  agents: ({ id: string; name?: string } & Usage)[]
  services: ({ name: string } & Usage)[]
}

export function SystemLoad({ close, request }: { close: () => void; request: <T>(path: string) => Promise<T> }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [load, setLoad] = useState<Load>()
  const [error, setError] = useState('')
  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    let stopped = false
    const read = () => request<Load>('/usage').then(result => {
      if (stopped) return
      setLoad(result)
      setError('')
    }).catch((failure: Error) => { if (!stopped) setError(failure.message) })
    void read()
    const timer = setInterval(read, 3000)
    return () => { stopped = true; clearInterval(timer) }
  }, [request])

  const rows = load ? [...load.agents, ...load.services] : []
  const measured = rows.every(row => row.cpu !== undefined)
  const processors = rows.reduce((sum, row) => sum + (row.cpu ?? 0), 0) / 100
  const memory = rows.reduce((sum, row) => sum + (row.memory ?? 0), 0)
  const row = (key: string, name: string, usage: Usage) => <tr key={key}>
    <th scope="row">{name}</th>
    <td>{processorText(usage.cpu)}</td>
    <td className={nearlyFull(usage) ? 'error' : undefined}>{memoryText(usage, load!.host.memory)}{nearlyFull(usage) && ' · almost full'}</td>
  </tr>
  return <dialog className="system-load" ref={dialog} onCancel={close} aria-labelledby="system-load-title">
    <div className="create-form">
      <div className="key-row"><h2 id="system-load-title">System load</h2><button onClick={close} autoFocus>Close</button></div>
      {error ? <p role="alert" className="error">{error}</p> : !load ? <p role="status">Reading what OpenBorg uses…</p> : <>
        <p>OpenBorg is using <strong>{measured ? processors.toFixed(1) : '…'} of {load.host.cpus} processors</strong> and <strong>{size(memory)} of {size(load.host.memory)}</strong> of the memory Docker has.</p>
        {load.host.budget && <p>Running computers may have <strong>{size(load.host.budget)}</strong> together. A computer that does not fit waits until another one stops.</p>}
        <table>
          <caption>Agent computers that are running</caption>
          <thead><tr><th scope="col">Agent</th><th scope="col">Processor</th><th scope="col">Memory</th></tr></thead>
          <tbody>{load.agents.length ? load.agents.map(agent => row(agent.id, agent.name ?? agent.id, agent))
            : <tr><td colSpan={3}>No computer is running.</td></tr>}</tbody>
        </table>
        <table>
          <caption>OpenBorg’s own services</caption>
          <thead><tr><th scope="col">Service</th><th scope="col">Processor</th><th scope="col">Memory</th></tr></thead>
          <tbody>{load.services.map(service => row(service.name, service.name, service))}</tbody>
        </table>
        <p className="log-note">Processor use is a share of one processor, so 200% is two processors busy. A computer whose memory is almost full starts again when a page needs more. <strong>Agent settings → Computer memory</strong> gives one agent’s computer more, <code>OPENBORG_COMPUTER_MEMORY_MB</code> sets how much each computer gets, and <code>OPENBORG_COMPUTERS_MEMORY_MB</code> how much all running computers may have together.</p>
      </>}
    </div>
  </dialog>
}
