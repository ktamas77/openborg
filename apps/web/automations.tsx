import { useEffect, useRef, useState, type FormEvent } from 'react'

type Agent = { id: string; name: string }
type Automatic = {
  id: string; name: string; agent_name: string; profile_name: string; kind: 'once' | 'cron' | 'webhook'
  notification_channel: string | null; agent_id: string; review_run: string | null
  cron: string | null; timezone: string; next_run_at: string | null; paused: boolean
}
type Occurrence = {
  name: string; agent_id: string; run_id: string | null; scheduled_for: string; source: string; reason: string | null
  status: string | null; review_reason: string | null; error: string | null; ready_attempts: number | null
  notification_state: string | null; notification_error: string | null
}
type Pull = {
  id: string; repository: string; number: number; title: string
  status: 'open' | 'closed' | 'merged'; checked_at: string
}
type ScheduleData = { automations: Automatic[]; history: Occurrence[] }

const date = (value: string) => new Date(value).toLocaleString()

type AutomationRequest = <T>(path: string, data?: unknown) => Promise<T>

function routineStatus(item: Automatic) {
  if (item.paused) return 'Paused'
  if (item.kind === 'webhook') return 'Webhook'
  return item.next_run_at ? 'Next run ' + date(item.next_run_at) : 'One-time schedule complete'
}

export function AgentActivity({ agent, request }: { agent: Agent; request: AutomationRequest }) {
  const [data, setData] = useState<ScheduleData>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [managing, setManaging] = useState(false)
  const [pulls, setPulls] = useState<Pull[]>([])
  const pullPath = '/agents/' + agent.id + '/pull-requests'
  const query = '/automations?agent=' + agent.id

  useEffect(() => {
    if (pending) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const [result, linked] = await Promise.all([request<ScheduleData>(query), request<Pull[]>(pullPath)])
        if (active) { setData(result); setPulls(linked) }
      } catch (failure) {
        if (active) setError((failure as Error).message)
      } finally {
        if (active) timer = setTimeout(load, 2400)
      }
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [pending, pullPath, query, request])

  async function refreshPull(id: string) {
    setPending(true)
    setError('')
    try {
      await request(pullPath + '/' + id + '/refresh', {})
      setPulls(await request<Pull[]>(pullPath))
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setPending(false)
    }
  }

  async function toggle(item: Automatic) {
    setPending(true)
    setError('')
    try {
      await request('/automations/' + item.id + '/pause', { paused: !item.paused })
      setData(await request<ScheduleData>(query))
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setPending(false)
    }
  }

  return <div className="create-form routine-activity" role="region" aria-label="Agent activity">
    {!!pulls.length && <section aria-label="GitHub pull requests">
      <h2>Pull requests</h2>
      <ul className="vault-records">{pulls.map(pull => <li key={pull.id}>
        <div className="key-row">
          <div>
            <a href={'https://github.com/' + pull.repository + '/pull/' + pull.number} target="_blank" rel="noreferrer">{pull.title}</a>
            <p>{pull.repository} #{pull.number} · Checked {date(pull.checked_at)}</p>
          </div>
          <span className="chip">{pull.status === 'merged' ? 'Merged' : pull.status === 'closed' ? 'Closed' : 'Open'}</span>
          {pull.status !== 'merged' && <button disabled={pending} onClick={() => void refreshPull(pull.id)}>Refresh status</button>}
        </div>
      </li>)}</ul>
    </section>}
    <div className="key-row">
      <h2>Routines</h2>
      <button onClick={() => setManaging(true)}>Manage routines</button>
    </div>
    {error && <p role="alert" className="error">{error}</p>}
    {!data && !error && <p role="status">Loading routines…</p>}
    {data?.automations.length === 0 && <p>No routines for this agent.</p>}
    {!!data?.automations.length && <ul className="vault-records">{data.automations.map(item => <li key={item.id}>
      <div className="key-row">
        <div><strong>{item.name}</strong><p>{item.review_run ? 'Needs review' : routineStatus(item)}</p></div>
        <button disabled={pending} onClick={() => void toggle(item)}>{item.paused ? 'Resume' : 'Pause'}</button>
      </div>
    </li>)}</ul>}
    {!!data?.history.length && <section aria-label="Recent runs">
      <h3>Recent runs</h3>
      <ul className="vault-records">{data.history.slice(0, 5).map((item, index) => <li key={item.run_id ?? item.scheduled_for + index}>
        <div className="key-row">
          <div><strong>{item.name}</strong><p>{date(item.scheduled_for)}</p></div>
          <span className="chip">{item.review_reason ? 'Needs review' : item.status ?? 'Skipped'}</span>
        </div>
      </li>)}</ul>
    </section>}
    {managing && <Automations agents={[agent]} scoped close={() => setManaging(false)} request={request} />}
  </div>
}

export function Automations({ agents, close, request, scoped = false }: {
  agents: Agent[]; close: () => void; request: AutomationRequest; scoped?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [data, setData] = useState<ScheduleData>()
  const [creating, setCreating] = useState(false)
  const [agent, setAgent] = useState(agents[0]?.id ?? '')
  const [trigger, setTrigger] = useState<Automatic['kind'] | 'daily'>('once')
  const kind = trigger === 'daily' ? 'cron' : trigger
  const [profiles, setProfiles] = useState<{ id: string; name: string }[]>([])
  const [profile, setProfile] = useState('default')
  const [channels, setChannels] = useState<{ id: string; name: string; channels: string[] }[]>([])
  const [notify, setNotify] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [webhook, setWebhook] = useState<{ id: string; token: string }>()
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone

  const query = '/automations' + (scoped ? '?agent=' + agents[0].id : '')
  const refresh = async () => setData(await request<ScheduleData>(query))
  useEffect(() => {
    dialog.current?.showModal()
    refresh().catch(failure => setError(failure.message))
    const timer = setInterval(() => refresh().catch(() => {}), 2400)
    return () => clearInterval(timer)
  }, [])
  useEffect(() => {
    if (!creating || !agent) return
    let current = true
    setProfiles([])
    setChannels([])
    setNotify('')
    Promise.all([
      request<{ active: string; profiles: { id: string; name: string }[] }>('/agents/' + agent + '/profiles'),
      request<{ id: string; name: string; channels: string[] }[]>('/automations/notification-options?agent=' + agent),
    ]).then(([result, destinations]) => {
      if (current) {
        setProfiles(result.profiles)
        setProfile(result.active)
        setChannels(destinations)
      }
    }).catch(failure => { if (current) setError(failure.message) })
    return () => { current = false }
  }, [agent, creating])

  async function act(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await action(); await refresh() }
    catch (failure) { setError((failure as Error).message) }
    finally { setBusy(false) }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const { time, ...data } = Object.fromEntries(fields)
    const [hour, minute] = String(time).split(':').map(Number)
    const [credential, channel] = notify.split(':')
    void act(async () => {
      const result = await request<{ id: string; webhookToken?: string }>('/automations', {
        ...data, agent, profile, kind, cron: trigger === 'daily' ? minute + ' ' + hour + ' * * *' : data.cron,
        notification: notify ? { credential, channel } : undefined,
        when: kind === 'once' ? new Date(String(data.when)).toISOString() : undefined,
      })
      if (result.webhookToken) setWebhook({ id: result.id, token: result.webhookToken })
      setCreating(false)
    })
  }

  return <dialog className="billing" ref={dialog} onCancel={close} aria-labelledby="automation-title">
    <div className="create-form">
      <div className="key-row"><h2 id="automation-title">Automations</h2><button onClick={close}>Close</button></div>
      {error && <p role="alert" className="error">{error}</p>}
      {webhook && <div className="vault-form">
        <h3>Webhook credentials</h3>
        <p>Save this token now. Send it as a Bearer token with a unique Idempotency-Key header on each event.</p>
        <label>Endpoint<input readOnly value={location.origin + '/api/hooks/' + webhook.id} /></label>
        <label>Token<input readOnly value={webhook.token} /></label>
        <div className="actions"><button onClick={() => setWebhook(undefined)}>Done</button></div>
      </div>}
      {!creating && <div><button className="primary" disabled={!agents.length} onClick={() => setCreating(true)}>New automation</button></div>}
      {!agents.length && <p>Create an agent to run an automation.</p>}
      {creating && <form className="vault-form" onSubmit={submit}>
        <label>Name<input name="name" placeholder="Morning report" maxLength={80} required /></label>
        {!scoped && <label>Agent<select aria-label="Agent" value={agent} onChange={event => setAgent(event.target.value)}>
          {agents.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select></label>}
        <label>Browser profile<select aria-label="Browser profile" value={profile} onChange={event => setProfile(event.target.value)}>
          {profiles.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select></label>
        <label>Task<textarea name="prompt" rows={3} maxLength={10000} required /></label>
        <label>Trigger<select aria-label="Trigger" value={trigger} onChange={event => setTrigger(event.target.value as typeof trigger)}>
          <option value="once">One time</option><option value="daily">Every day</option><option value="cron">Custom cron</option><option value="webhook">Webhook</option>
        </select></label>
        {kind === 'once' && <label>Local date and time<input type="datetime-local" name="when" required /></label>}
        {kind === 'cron' && <>
          {trigger === 'daily' ? <label>Time<input type="time" name="time" required /></label>
            : <label>Cron schedule<input name="cron" placeholder="0 8 * * *" maxLength={100} required /></label>}
          <label>Time zone<input name="timezone" defaultValue={timeZone} maxLength={80} required /></label>
        </>}
        <label>Run condition<select name="condition" aria-label="Run condition">
          <option value="always">Always</option><option value="previous_completed">Previous run completed</option>
        </select></label>
        {channels.length > 0 && <label>Slack notification<select aria-label="Slack notification" value={notify} onChange={event => setNotify(event.target.value)}>
          <option value="">Off</option>
          {channels.flatMap(item => item.channels.map(channel => <option key={item.id + channel} value={item.id + ':' + channel}>{item.name} · {channel}</option>))}
        </select></label>}
        <div className="actions"><button type="button" onClick={() => setCreating(false)}>Cancel</button>
          <button className="primary" disabled={busy || !profiles.length}>Save automation</button></div>
      </form>}
      {data ? data.automations.length ? <ul className="vault-records">{data.automations.map(item => <li key={item.id}>
        <div className="key-row">
          <div><h3>{item.name}</h3><p>{item.agent_name} · {item.profile_name}</p></div>
          <div className="actions">
            <button disabled={busy} onClick={() => act(async () => {
              await request('/automations/' + item.id + '/pause', { paused: !item.paused })
            })}>{item.paused ? 'Resume' : 'Pause'}</button>
            <button disabled={busy || item.paused || !!item.review_run} onClick={() => act(async () => { await request('/automations/' + item.id + '/run', {}) })}>Run now</button>
          </div>
        </div>
        {item.review_run && <div className="approval">
          <strong>Needs review</strong>
          <p>Check the previous run and its external changes before resuming this automation.</p>
          <button disabled={busy} onClick={() => act(async () => {
            await request('/agents/' + item.agent_id + '/runs/' + item.review_run + '/review', {})
          })}>Mark reviewed</button>
        </div>}
        <p>{routineStatus(item)}</p>
        {item.notification_channel && <p>Slack · {item.notification_channel}</p>}
        {item.cron && <p><code>{item.cron}</code> · {item.timezone}</p>}
      </li>)}</ul> : <p>No automations yet.</p> : <p role="status">Loading automations…</p>}
      {data?.history.length ? <details open>
        <summary>Execution history</summary>
        <ul className="vault-records">{data.history.map((item, i) => <li key={item.run_id ?? item.name + item.scheduled_for + i}>
          <div className="key-row">
            <div><strong>{item.name}</strong><p>{date(item.scheduled_for)} · {item.source}{item.ready_attempts && item.ready_attempts > 1 ? ' · Attempt ' + item.ready_attempts : ''}</p></div>
            <span className="chip">{item.review_reason ? 'Needs review' : item.status ?? 'Skipped'}</span>
          </div>
          {item.notification_state && <p>Slack · {item.notification_state}{item.notification_error ? ' · ' + item.notification_error : ''}</p>}
          {(item.error || item.reason) && <p>{item.error || item.reason}</p>}
          {(item.status === 'queued' || item.status === 'running') && <button disabled={busy} onClick={() => act(async () => {
            await request('/agents/' + item.agent_id + '/runs/' + item.run_id + '/cancel', {})
          })}>Cancel run</button>}
        </li>)}</ul>
      </details> : null}
    </div>
  </dialog>
}
