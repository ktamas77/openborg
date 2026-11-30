import { useEffect, useRef, useState, type FormEvent } from 'react'

import { providerIds, providerNames } from '../control/providers.ts'

type Usage = {
  calls: number
  inputTokens: number
  outputTokens: number
  estimatedMicros: number | null
  unreported: number
  unpriced: number
}
type Ledger = {
  total: Usage
  agents: (Usage & { id: string; name: string })[]
  runs: (Usage & { id: string; name: string; provider: string; model: string; lastCallAt: string })[]
}

const number = new Intl.NumberFormat()
const money = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 })
const cost = (value: number | null) => value === null ? '—' : money.format(value / 1_000_000)

type Period = 'day' | 'week' | 'month'
type Limits = {
  agents: { id: string; name: string }[]
  limits: { period: Period; cap: number | null; remaining: number | null; unknown: number; reset: string }[]
}
const periodLabel = { day: 'Daily', week: 'Weekly', month: 'Monthly' }

function SpendingLimits() {
  const [agent, setAgent] = useState('')
  const [saved, setSaved] = useState(0)
  const [budget, setBudget] = useState<Limits>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const path = '/api/billing/limits'
  useEffect(() => {
    const abort = new AbortController()
    setError('')
    fetch(path + (agent ? '?agent=' + agent : ''), { signal: abort.signal }).then(async response => {
      if (!response.ok) throw new Error('Could not load spending limits')
      setBudget(await response.json())
    }).catch(failure => {
      if (!abort.signal.aborted) setError(failure.message)
    })
    return () => abort.abort()
  }, [agent, saved])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const caps = Object.fromEntries([...form].map(([period, amount]) => [period, amount === '' ? null : Math.round(Number(amount) * 100)]))
    setSaving(true)
    setError('')
    try {
      const response = await fetch(path, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: agent || null, ...caps }),
      })
      if (!response.ok) throw new Error('Could not save spending limits')
      setBudget(undefined)
      setSaved(number => number + 1)
    } catch (failure) { setError((failure as Error).message) }
    finally { setSaving(false) }
  }

  return <details>
    <summary>Spending limits</summary>
    <div className="create-form">
      <label>Apply limits to<select value={agent} disabled={saving} onChange={event => {
        setBudget(undefined)
        setAgent(event.target.value)
      }}>
        <option value="">Entire installation</option>
        {budget?.agents.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <p>Leave a limit blank to turn it off. Limits use estimated model costs in USD.</p>
      {budget && <form className="create-form" key={agent + saved} onSubmit={save}>
        {budget.limits.map(item => <label key={item.period}>
          {periodLabel[item.period]} limit (USD)
          <input name={item.period} type="number" min="0" max="1000000" step="0.01"
            placeholder="Off" defaultValue={item.cap === null ? '' : item.cap / 1_000_000} />
          <small>{item.cap === null ? 'Off' : item.unknown ? 'Some model costs are unknown'
            : cost(item.remaining) + ' remaining'} · Resets {new Date(item.reset).toLocaleString(undefined, {
              dateStyle: 'medium', timeStyle: 'short',
            })}</small>
        </label>)}
        <div className="actions"><button type="submit" className="primary" disabled={saving}>Save limits</button></div>
      </form>}
      {error && <p role="alert" className="error">{error}</p>}
    </div>
  </details>
}

export function Billing({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('days=30')
  const [ledger, setLedger] = useState<Ledger>()
  const [error, setError] = useState('')
  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    const abort = new AbortController()
    setError('')
    setLedger(undefined)
    fetch('/api/billing?' + query, { signal: abort.signal }).then(async response => {
      if (!response.ok) throw new Error('Could not load usage')
      setLedger(await response.json())
    }).catch(failure => {
      if (!abort.signal.aborted) setError(failure.message)
    })
    return () => abort.abort()
  }, [query])

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const filters = new URLSearchParams()
    for (const [key, value] of new FormData(event.currentTarget)) {
      if (typeof value === 'string' && value.trim()) filters.set(key, value.trim())
    }
    setQuery(filters.toString())
  }

  return <dialog className="billing" ref={dialog} onCancel={close} aria-labelledby="billing-title">
    <div className="create-form">
      <div className="key-row"><div><p className="breadcrumb">Profile</p><h2 id="billing-title">Billing</h2></div><button onClick={close}>Close</button></div>
      <SpendingLimits />
      <form className="billing-filters" onSubmit={apply} aria-label="Billing filters">
        <label>Period<select name="days" defaultValue="30"><option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option><option value="all">All time</option></select></label>
        <label>Provider<select name="provider"><option value="">All providers</option>{providerIds.map(id => <option key={id} value={id}>{providerNames[id]}</option>)}</select></label>
        <label>Model<input name="model" placeholder="All models" maxLength={100} /></label>
        <button type="submit">Apply</button>
      </form>
      {error ? <p role="alert" className="error">{error}</p> : ledger ? <>
        <dl className="billing-totals">
          <div><dt>Estimated cost</dt><dd>{cost(ledger.total.estimatedMicros)}</dd></div>
          <div><dt>Input tokens</dt><dd>{number.format(ledger.total.inputTokens)}</dd></div>
          <div><dt>Output tokens</dt><dd>{number.format(ledger.total.outputTokens)}</dd></div>
        </dl>
        {(ledger.total.unpriced > 0 || ledger.total.unreported > 0) && <p>Estimates omit {ledger.total.unpriced} calls without rates and {ledger.total.unreported} calls without reported usage.</p>}
        {ledger.total.calls > 0 ? <>
          <h3>By agent</h3>
          <div className="billing-scroll"><table><thead><tr><th>Agent</th><th>Tokens</th><th>Estimated cost</th></tr></thead><tbody>
            {ledger.agents.map(agent => <tr key={agent.id}><td>{agent.name}</td><td>{number.format(agent.inputTokens + agent.outputTokens)}</td><td>{cost(agent.estimatedMicros)}</td></tr>)}
          </tbody></table></div>
          <details><summary>Recent runs</summary>
            <div className="billing-scroll"><table><thead><tr><th>Agent</th><th>Model</th><th>Tokens</th><th>Estimated cost</th></tr></thead><tbody>
              {ledger.runs.map(run => <tr key={run.id + run.provider + run.model}><td>{run.name}</td><td>{run.model}</td><td>{number.format(run.inputTokens + run.outputTokens)}</td><td>{cost(run.estimatedMicros)}</td></tr>)}
            </tbody></table></div>
          </details>
        </> : <p>No model calls in this period.</p>}
        <p>Estimates use standard USD rates. See your provider invoice for actual charges.</p>
      </> : <p role="status">Loading usage…</p>}
    </div>
  </dialog>
}
