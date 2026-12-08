import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TaskTurnLimit } from '../apps/control/model-tools.ts'
import { limitMessage, taskLimit, taskLimitDefaults } from '../apps/control/task-limits.ts'
import { compatibleEndpoint } from '../apps/control/openai.ts'

test('a compatible endpoint can be private over HTTP, but sending an API key requires HTTPS', () => {
  assert.equal(compatibleEndpoint('http://ollama:11434/v1'), 'http://ollama:11434/v1')
  assert.equal(compatibleEndpoint('https://openrouter.ai/api/v1', 'test-token'), 'https://openrouter.ai/api/v1')
  assert.throws(() => compatibleEndpoint('http://ollama:11434/v1', 'test-token'), /HTTPS/)
  for (const endpoint of ['file:///var/run/docker.sock', 'https://user:token@server.example/v1', 'https://server.example/v1?key=secret']) {
    assert.throws(() => compatibleEndpoint(endpoint), /base URL/)
  }
})

test('task limits default to 40 turns and 5 minutes and can be overridden or disabled', () => {
  assert.deepEqual(taskLimitDefaults({}), { turns: 40, minutes: 5 })
  assert.deepEqual(taskLimitDefaults({ OPENBORG_MAX_TASK_TURNS: '', OPENBORG_MAX_TASK_MINUTES: '' }), { turns: 40, minutes: 5 })
  assert.deepEqual(taskLimitDefaults({ OPENBORG_MAX_TASK_TURNS: '80', OPENBORG_MAX_TASK_MINUTES: '30' }), { turns: 80, minutes: 30 })
  assert.deepEqual(taskLimitDefaults({ OPENBORG_MAX_TASK_TURNS: '0', OPENBORG_MAX_TASK_MINUTES: '0' }), { turns: 0, minutes: 0 },
    'Zero turns a limit off')
  assert.equal(taskLimit('turns', '1000'), 1000)
  assert.equal(taskLimit('minutes', '1440'), 1440)
  for (const invalid of ['-2', '1.5', '1001', 'x', '00', '08']) {
    assert.throws(() => taskLimit('turns', invalid), /OPENBORG_MAX_TASK_TURNS must be 0 or a whole number from 1 to 1000/)
  }
  for (const invalid of ['-1', '0.5', '1441', 'day']) {
    assert.throws(() => taskLimit('minutes', invalid), /OPENBORG_MAX_TASK_MINUTES must be 0 or a whole number from 1 to 1440/)
  }
})

test('a task that reaches a limit says which one and how to go on', () => {
  assert.equal(new TaskTurnLimit(40).message, limitMessage('turns', 40))
  assert.match(limitMessage('turns', 40), /^This task reached its 40-turn limit\. Continue it or send a follow-up, /)
  assert.match(limitMessage('minutes', 5), /^This task reached its 5-minute limit\./)
})
