import assert from 'node:assert/strict'
import { test } from 'node:test'

// The agent image's own code is plain JavaScript, which this project's type check does not read.
const { closedReason, failureReason, reasonLine } = await import('../infrastructure/agent-image/exit-reason.mjs' as string) as {
  closedReason: (memoryEvents: string) => string; failureReason: (message: unknown) => string; reasonLine: (reason: unknown) => string
}

// What the kernel keeps for a computer, as read from a computer on the test stack.
const events = (ended: number, group = 0) => `low 0\nhigh 0\nmax 795\noom ${ended}\noom_kill ${ended}\noom_group_kill ${group}\n`

test('a browser that closed says so, and adds that memory ran out when the kernel ended programs', () => {
  assert.equal(closedReason(events(0)), 'The browser closed.')
  assert.equal(closedReason(events(3)), 'The browser closed. The computer ran out of memory, and 3 of its programs were ended.')
  assert.equal(closedReason(events(12)), 'The browser closed. The computer ran out of memory, and 12 of its programs were ended.')
  assert.equal(closedReason(''), 'The browser closed.', 'The file could not be read')
})

test('only the count of ended programs is read, not the lines beside it', () => {
  // The limit was reached many times and nothing was ended, which is a slow computer and not a closed browser.
  assert.equal(closedReason('low 0\nhigh 0\nmax 13246\noom 0\noom_kill 0\noom_group_kill 0\n'), 'The browser closed.')
  assert.equal(closedReason(events(0, 5)), 'The browser closed.', 'oom_group_kill is another count')
  assert.equal(closedReason('oom 7\n'), 'The browser closed.')
  assert.equal(closedReason('oom_kill many\n'), 'The browser closed.')
})

test('a launch failure keeps Playwright’s first line and what Chromium printed as errors', () => {
  const message = [
    'browserType.launchPersistentContext: Target page, context or browser has been closed',
    'Browser logs:',
    '',
    '<launching> /usr/bin/chromium --user-data-dir=/home/borgdesk/.config/openborg/profiles/default',
    '<launched> pid=77',
    '[pid=77][err] [77:77:1209/101112.130:ERROR:process_singleton_posix.cc(340)] The profile appears to be in use by another Chromium process',
    '[pid=77][out] something on standard output',
    '[pid=77][err] Chromium has locked the profile so that it doesn’t get corrupted.',
  ].join('\n')
  assert.equal(failureReason(message), 'browserType.launchPersistentContext: Target page, context or browser has been closed ' +
    '[77:77:1209/101112.130:ERROR:process_singleton_posix.cc(340)] The profile appears to be in use by another Chromium process ' +
    'Chromium has locked the profile so that it doesn’t get corrupted.')
  assert.equal(failureReason('Invalid profile'), 'Invalid profile')
  assert.equal(failureReason(undefined), 'undefined', 'Whatever was thrown is still said')
})

test('the reason is one line with the marker the runtime manager looks for, and it is cut', () => {
  assert.equal(reasonLine('The browser\n closed.\t Twice.  '), 'openborg-reason: The browser closed. Twice.')
  const long = reasonLine('x'.repeat(2000))
  assert.equal(long.length, 'openborg-reason: '.length + 500)
  assert.ok(!reasonLine('first\nopenborg-reason: second').includes('\n'), 'A reason cannot start a second line of its own')
})
