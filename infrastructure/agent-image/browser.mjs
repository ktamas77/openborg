import { chromium } from 'playwright-core'
import { createServer } from 'node:net'
import { chmod, readFile, rm, writeFile } from 'node:fs/promises'

// When this program gives up, it says why on one line that starts with "openborg-reason: ". The runtime manager
// copies that line into the system log, so the owner can see why a computer keeps starting again.
const giveUp = reason => {
  console.error('openborg-reason: ' + reason.replace(/\s+/g, ' ').slice(0, 500))
  process.exit(1)
}
process.on('uncaughtException', failure => {
  console.error(failure)
  // Playwright's message quotes what Chromium printed before it failed, which is where the cause usually is.
  const [first, ...rest] = String(failure?.message ?? failure).split('\n')
  giveUp([first, ...rest.filter(line => line.includes('[err]')).map(line => line.replace(/^.*?\[err\]\s*/, ''))].join(' '))
})
const profile = process.env.OPENBORG_PROFILE ?? 'default'
if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(profile)) throw new Error('Invalid profile')
const profileFolder = '/home/borgdesk/.config/openborg/profiles/' + profile
// A computer that was killed leaves Chromium's lock in the profile. Chromium takes over a lock from its own host
// name, but a computer created anew, as after an upgrade, has another name, and Chromium then refuses to start.
// Nothing in this computer runs a browser before this line, so a lock found here is always a leftover.
await Promise.all(['SingletonLock', 'SingletonCookie', 'SingletonSocket'].map(name => rm(profileFolder + '/' + name, { force: true })))
const browser = await chromium.launchPersistentContext(
  profileFolder,
  {
    executablePath: '/usr/bin/chromium',
    headless: false,
    handleSIGTERM: false,
    chromiumSandbox: true,
    args: ['--start-maximized'],
    ignoreDefaultArgs: ['--disable-extensions', '--enable-unsafe-swiftshader', '--unsafely-disable-devtools-self-xss-warnings'],
    viewport: null,
    proxy: { server: process.env.HTTP_PROXY },
    timeout: 20000,
  },
)
const pendingClicks = new WeakMap()
await browser.exposeBinding('__openborgReportClick', ({ page }, point) => {
  const click = pendingClicks.get(page)
  if (click) click.point ??= point
})
function reportClick() {
  addEventListener('pointerdown', event => {
    if (event.isTrusted && event.button === 0 && typeof window.__openborgReportClick === 'function') {
      void window.__openborgReportClick({ x: Math.round(event.screenX), y: Math.round(event.screenY) }).catch(() => {})
    }
  }, { capture: true })
}
await browser.addInitScript(reportClick)
await Promise.all(browser.pages().map(page => page.evaluate(reportClick)))
const watchPage = page => page.on('crash', () => { void page.close().catch(() => {}) })
browser.on('page', watchPage)
for (const page of browser.pages()) watchPage(page)
await (browser.pages()[0] ?? await browser.newPage()).evaluate(() => document.readyState)
// When the computer runs out of memory the kernel ends Chromium or one of its pages, and its count is the only trace.
const closedByItself = async () => {
  const ended = Number(/^oom_kill (\d+)/m.exec(await readFile('/sys/fs/cgroup/memory.events', 'utf8').catch(() => ''))?.[1] ?? 0)
  giveUp('The browser closed.' + (ended ? ' The computer ran out of memory, and ' + ended + ' of its programs were ended.' : ''))
}
browser.on('close', closedByItself)
const socketPath = process.env.XDG_RUNTIME_DIR + '/browser.sock'
const server = createServer({ allowHalfOpen: true }, socket => {
  socket.setTimeout(24000, () => socket.destroy())
  const chunks = []
  let size = 0
  socket.on('error', () => {})
  socket.on('data', chunk => {
    size += chunk.length
    if (size > 8192) socket.destroy()
    else chunks.push(chunk)
  })
  socket.on('end', async () => {
    try {
      const request = JSON.parse(Buffer.concat(chunks).toString())
      const page = browser.pages().filter(tab => !tab.isClosed()).at(-1) ?? await browser.newPage()
      if (request.url) {
        const url = new URL(request.url)
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
          throw new Error('Use an HTTP or HTTPS URL without credentials')
        }
        await page.bringToFront()
        await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: 18000 })
      }
      const click = {}
      if (request.action) {
        const element = page.locator(request.selector)
        const options = { timeout: 6000 }
        if (request.action === 'click') {
          if (request.trackPointer === true) pendingClicks.set(page, click)
          try { await element.click(options) }
          finally { if (pendingClicks.get(page) === click) pendingClicks.delete(page) }
        }
        if (request.action === 'fill') await element.fill(request.value, options)
        if (request.action === 'press') await element.press(request.value, options)
      }
      const body = await page.locator('body').innerText({ timeout: 4000 }).catch(() => '')
      socket.end(JSON.stringify({ title: await page.title(), url: page.url(), text: body.slice(0, 12000), pointer: click.point }))
    } catch (error) {
      socket.end(JSON.stringify({ error: String(error).slice(0, 1500) }))
    }
  })
})
server.listen(socketPath, async () => {
  await chmod(socketPath, 0o600)
  await writeFile(process.env.XDG_RUNTIME_DIR + '/ready', '')
})
// Close Chromium through Playwright so profile data is flushed before the container stops. Only this program's own
// listener comes off. Playwright waits on one of its own for the close to finish, and with every listener removed
// the close never returned: Chromium was gone in a moment, and Docker killed the computer ten seconds later.
process.once('SIGTERM', async () => {
  browser.off('close', closedByItself)
  await browser.close()
  process.exit()
})
