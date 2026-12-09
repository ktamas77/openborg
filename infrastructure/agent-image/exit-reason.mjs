// Why the browser of an agent's computer ended, worded for the owner. The runtime manager copies the line into the
// system log. These are kept apart from browser.mjs so that they can be tested without a computer.

// The one line the runtime manager looks for in what the computer wrote.
export const reasonLine = reason => 'openborg-reason: ' + String(reason).replace(/\s+/g, ' ').trim().slice(0, 500)

// Playwright's message quotes what Chromium printed before it failed, which is where the cause usually is.
export function failureReason(message) {
  const [first, ...rest] = String(message).split('\n')
  return [first, ...rest.filter(line => line.includes('[err]')).map(line => line.replace(/^.*?\[err\]\s*/, ''))].join(' ')
}

// When the computer runs out of memory the kernel ends Chromium or one of its pages, and the count in the control
// group's memory.events is the only trace. That file is given here as text, empty when it could not be read.
export function closedReason(memoryEvents) {
  const ended = Number(/^oom_kill (\d+)$/m.exec(memoryEvents)?.[1] ?? 0)
  return 'The browser closed.' + (ended ? ' The computer ran out of memory, and ' + ended + ' of its programs were ended.' : '')
}
