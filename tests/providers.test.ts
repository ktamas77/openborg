import assert from 'node:assert/strict'
import { test } from 'node:test'
import { taskTurnLimit } from '../apps/control/model-tools.ts'
import { compatibleEndpoint } from '../apps/control/openai.ts'

test('a compatible endpoint can be private over HTTP, but sending an API key requires HTTPS', () => {
  assert.equal(compatibleEndpoint('http://ollama:11434/v1'), 'http://ollama:11434/v1')
  assert.equal(compatibleEndpoint('https://openrouter.ai/api/v1', 'test-token'), 'https://openrouter.ai/api/v1')
  assert.throws(() => compatibleEndpoint('http://ollama:11434/v1', 'test-token'), /HTTPS/)
  for (const endpoint of ['file:///var/run/docker.sock', 'https://user:token@server.example/v1', 'https://server.example/v1?key=secret']) {
    assert.throws(() => compatibleEndpoint(endpoint), /base URL/)
  }
})

test('task turn limits default to 40 and can be overridden or disabled', () => {
  assert.equal(taskTurnLimit(undefined), 40)
  assert.equal(taskTurnLimit(''), 40)
  assert.equal(taskTurnLimit('80'), 80)
  assert.equal(taskTurnLimit('0'), Infinity)
  for (const invalid of ['-2', '1.5', '129', 'x']) {
    assert.throws(() => taskTurnLimit(invalid), /OPENBORG_MAX_TASK_TURNS/)
  }
})
