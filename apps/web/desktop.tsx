import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import RFB from '@novnc/novnc'
import { wsUrl, type Lease } from './computer-stream.ts'

function hasDesktopFrame(canvas: HTMLCanvasElement | null) {
  return !!canvas?.width && !!canvas.height &&
    !!canvas.getContext('2d')?.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data[3]
}

export default function Desktop({ agent, lease, handoff }: { agent: { id: string }; lease?: Lease; handoff: boolean }) {
  const screen = useRef<HTMLDivElement>(null)
  const retained = useRef<HTMLCanvasElement>(null)
  const expiry = useRef<ReturnType<typeof setTimeout>>(undefined)
  const [hasRetainedFrame, setHasRetainedFrame] = useState(false)
  const [connection, setConnection] = useState('Connecting…')
  const [attempt, retry] = useState(0)
  const [remoteText, setRemoteText] = useState('')
  const [pointer, setPointer] = useState<{ left: number; top: number; click: number }>()
  const client = useRef<RFB | null>(null)
  function clearFrame() {
    clearTimeout(expiry.current)
    if (retained.current) retained.current.width = 0
    setHasRetainedFrame(false)
  }
  useLayoutEffect(() => {
    if (!handoff || !retained.current || !client.current) return
    const canvas = screen.current?.querySelector('canvas') ?? null
    if (!hasDesktopFrame(canvas) || !canvas) return
    retained.current.width = canvas.width
    retained.current.height = canvas.height
    retained.current.getContext('2d')?.drawImage(canvas, 0, 0)
    setHasRetainedFrame(true)
    // Keep stale pixels briefly if the replacement stream cannot connect.
    expiry.current = setTimeout(clearFrame, 2500)
  }, [handoff])
  useEffect(() => () => clearTimeout(expiry.current), [])
  useEffect(() => {
    if (!screen.current) return
    setConnection('Connecting…')
    const rfb = new RFB(screen.current, wsUrl(agent, lease ? 'control' : 'watch', lease))
    rfb.viewOnly = !lease
    rfb.scaleViewport = true
    const canvas = screen.current.querySelector('canvas')
    let animation = 0
    const connected = () => {
      const deadline = performance.now() + 2000
      const waitForFrame = () => {
        if (!hasDesktopFrame(canvas) && performance.now() < deadline) {
          animation = requestAnimationFrame(waitForFrame)
        } else {
          client.current = rfb
          setConnection('')
          clearFrame()
        }
      }
      waitForFrame()
    }
    const closed = () => {
      cancelAnimationFrame(animation)
      client.current = null
      setConnection('Desktop disconnected')
    }
    rfb.addEventListener('connect', connected)
    rfb.addEventListener('disconnect', closed)
    return () => {
      cancelAnimationFrame(animation)
      client.current = null
      rfb.removeEventListener('connect', connected)
      rfb.removeEventListener('disconnect', closed)
      rfb.disconnect()
    }
  }, [agent.id, lease, attempt])
  useEffect(() => {
    const viewer = screen.current
    const canvas = viewer?.querySelector('canvas')
    if (lease || connection || !viewer || !canvas) return
    const stream = new WebSocket(wsUrl(agent, 'pointer'))
    let point: { x: number; y: number; click: number } | undefined
    let timeout: ReturnType<typeof setTimeout>
    const update = () => {
      if (!point || point.x >= canvas.width || point.y >= canvas.height) return setPointer(undefined)
      const frame = canvas.getBoundingClientRect()
      const host = viewer.getBoundingClientRect()
      setPointer({
        left: frame.left - host.left + point.x * frame.width / canvas.width,
        top: frame.top - host.top + point.y * frame.height / canvas.height,
        click: point.click,
      })
    }
    const clear = () => {
      clearTimeout(timeout)
      point = undefined
      setPointer(undefined)
    }
    stream.onmessage = event => {
      if (typeof event.data !== 'string') return
      let coordinates
      try { coordinates = JSON.parse(event.data) } catch { return }
      if (coordinates === null) return clear()
      if (typeof coordinates !== 'object') return
      const { x, y } = coordinates
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0) return
      point = { x, y, click: performance.now() }
      update()
      clearTimeout(timeout)
      timeout = setTimeout(clear, 1800)
    }
    stream.onclose = clear
    const resize = new ResizeObserver(update)
    resize.observe(viewer)
    resize.observe(canvas)
    return () => {
      stream.onmessage = stream.onclose = null
      stream.close()
      resize.disconnect()
      clear()
    }
  }, [agent.id, connection, lease])

  function control(keysym: number, code: string) {
    const remote = client.current
    remote?.sendKey(0xffe3, 'ControlLeft', true)
    remote?.sendKey(keysym, code)
    remote?.sendKey(0xffe3, 'ControlLeft', false)
  }

  function sendText(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!client.current) return
    for (const character of remoteText) {
      const point = character.codePointAt(0)!
      client.current.sendKey(point <= 0xff ? point : 0x01000000 | point)
    }
    setRemoteText('')
  }

  return <>
    <div className="screen">
      <div className="rfb" ref={screen} aria-label={lease ? 'Controllable Linux desktop' : 'Read-only Linux desktop'} />
      <canvas className="desktop-handoff" ref={retained} hidden={!hasRetainedFrame} aria-hidden="true" />
      {!lease && !connection && !hasRetainedFrame && pointer && <div className="agent-pointer" aria-hidden="true"
        style={{ left: pointer.left, top: pointer.top }}>
        <span className="agent-pointer-click" key={pointer.click} />
        <svg width="20" height="22" viewBox="0 0 20 22"><path d="M1 1l17 10-7 1-3 7z" /></svg>
        <span className="agent-pointer-label">Agent</span>
      </div>}
    {connection && !hasRetainedFrame && <div className="screen-message">
      <span>{connection}</span>
      {connection === 'Desktop disconnected' && <button onClick={() => { setConnection('Connecting…'); retry(n => n + 1) }}>Reconnect</button>}
    </div>}
    </div>
    {lease && <div className="touch-controls mobile-only">
      <form onSubmit={sendText}>
        <label className="visually-hidden" htmlFor={'remote-text-' + agent.id}>Remote keyboard</label>
        <input id={'remote-text-' + agent.id} placeholder="Type on remote desktop" aria-label="Remote keyboard"
          autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
          value={remoteText} maxLength={1024} onChange={event => setRemoteText(event.target.value)} />
        <button disabled={!!connection || !remoteText}>Send text</button>
      </form>
      <div className="touch-keys" aria-label="Remote desktop keys">
        <button disabled={!!connection} onClick={() => control(0x6c, 'KeyL')}>Address bar</button>
        <button disabled={!!connection} onClick={() => control(0x76, 'KeyV')}>Paste</button>
        <button disabled={!!connection} onClick={() => client.current?.sendKey(0xff09, 'Tab')}>Tab</button>
        <button disabled={!!connection} onClick={() => client.current?.sendKey(0xff0d, 'Enter')}>Enter</button>
        <button disabled={!!connection} onClick={() => client.current?.sendKey(0xff1b, 'Escape')}>Esc</button>
        <button disabled={!!connection} onClick={() => client.current?.sendKey(0xff08, 'Backspace')}>Backspace</button>
      </div>
    </div>}
  </>
}
