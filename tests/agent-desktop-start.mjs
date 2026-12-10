import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A computer's browser opens maximized and with the keyboard, also when the window manager starts after it would
// have. The desktop here starts its window manager eight seconds late.
//
//   node tests/agent-desktop-start.mjs [agent image]
const image = process.argv[2] ?? process.env.OPENBORG_AGENT_IMAGE ?? 'openborg-agent:local'
const folder = mkdtempSync(join(tmpdir(), 'openborg-desktop-'))
const name = 'openborg-desktop-start-' + process.pid
const script = readFileSync(new URL('../infrastructure/agent-image/desktop.sh', import.meta.url), 'utf8')
const late = script.replace(/^dbus-launch --exit-with-session xfce4-session &$/m, '(sleep 8; dbus-launch --exit-with-session xfce4-session) &')
assert.notEqual(late, script, 'The desktop script still starts the window manager this way')
writeFileSync(join(folder, 'desktop.sh'), late)
chmodSync(join(folder, 'desktop.sh'), 0o755)
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const desktop = command => docker('exec', '-u', 'borgdesk', '-e', 'DISPLAY=:1', '-e', 'XAUTHORITY=/tmp/openborg-xauth', name, 'sh', '-c', command)
try {
  docker('run', '-d', '--name', name, '--network', 'none', '--security-opt',
    'seccomp=' + new URL('../infrastructure/agent-image/chromium-seccomp.json', import.meta.url).pathname,
    '-e', 'HTTP_PROXY=http://127.0.0.1:9', '-v', join(folder, 'desktop.sh') + ':/opt/openborg/desktop.sh:ro', image)
  let state
  for (let attempt = 0; attempt < 60 && !/Chromium/.test(state ?? ''); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 1000))
    try { state = desktop('xdotool getactivewindow getwindowname') } catch { /* Not up yet. */ }
  }
  assert.match(state ?? '', /Chromium$/, 'The browser has the keyboard')
  const [width, height] = desktop('xdotool getdisplaygeometry').split(' ').map(Number)
  const size = desktop('xdotool search --onlyvisible --class chromium getwindowgeometry | sed -n "s/.*Geometry: //p" | head -1').split('x').map(Number)
  assert.equal(size[0], width, 'The browser fills the width of the screen')
  assert.ok(size[1] >= height * 0.9, 'The browser fills the height of the screen: ' + size.join('x'))
  // The browser started once the window manager was there, not when the wait ran out.
  const age = program => Number(docker('exec', name, 'sh', '-c', 'ps -o etimes= -p "$(pgrep -o -x ' + program + ')"'))
  const [screen, windowManager, browser] = ['Xvfb', 'xfwm4', 'chromium'].map(age)
  assert.ok(browser <= windowManager, `The browser started ${windowManager - browser} s before the window manager`)
  assert.ok(screen - browser < 15, `The browser started ${screen - browser} s after the screen, so the wait ran out`)
} finally {
  try { docker('rm', '-f', name) } catch { /* It never started. */ }
  rmSync(folder, { recursive: true, force: true })
}
console.log('Verified that the browser opens maximized with the keyboard when the window manager starts late')
