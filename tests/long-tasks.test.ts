import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import type Anthropic from '@anthropic-ai/sdk'
import { runClaude } from '../apps/control/claude.ts'
import { runGemini } from '../apps/control/gemini.ts'
import { droppedScreenshot, keepScreenshots, systemPrompt, type ModelTurn } from '../apps/control/model-tools.ts'
import { runCompatible, runOpenAI } from '../apps/control/openai.ts'

// The task takes one screenshot per model call, enough of them to pass the point where the old ones are dropped.
const taken = keepScreenshots * 2 + 2
const screenshot = Buffer.from('a desktop screenshot').toString('base64')
// How many screenshots the request of each call should still carry.
const held = Array.from({ length: taken + 1 }, (_, call) => call < keepScreenshots * 2 ? call : call - keepScreenshots)
const count = (request: unknown, text: string) => JSON.stringify(request).split(JSON.stringify(text).slice(1, -1)).length - 1

function task(sent: unknown[]): ModelTurn {
  return {
    model: 'fixture-model', maxTurns: 40, instructions: '',
    history: [{ role: 'user', content: 'An earlier request' }, { role: 'assistant', content: 'An earlier reply' }, { role: 'user', content: 'Watch the screen' }],
    signal: AbortSignal.timeout(20_000), output: () => {}, tool: async () => ({ image: screenshot }),
    // The adapters change their conversation in place, so keep each request as it was when it was sent.
    beginCall: async (_round, request) => { sent.push(JSON.parse(JSON.stringify(request))) },
    reportUsage: async () => {},
  }
}

function assertOldScreenshotsDropped(sent: unknown[]) {
  assert.equal(sent.length, taken + 1)
  sent.forEach((request, call) => {
    assert.equal(count(request, screenshot), held[call], 'screenshots in call ' + call)
    assert.equal(count(request, droppedScreenshot), call - held[call], 'notes in call ' + call)
  })
}

test('Claude reads the unchanged part of a task from its cache and drops old screenshots in batches', async () => {
  type Sent = { system: Anthropic.TextBlockParam[]; messages: { role: string; content: (Anthropic.ContentBlockParam & { cache_control?: unknown })[] | string }[] }
  const sent: Sent[] = []
  let call = 0
  const client = { messages: { stream: () => ({
    on() {},
    finalMessage: async () => call++ < taken
      ? { stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: '', signature: 'fixture' }, { type: 'tool_use', id: 'call_' + call, name: 'screenshot', input: {} }] }
      : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done' }] },
  }) } } as unknown as Anthropic
  await runClaude(task(sent), client)
  assertOldScreenshotsDropped(sent)
  const blocks = (request: Sent) => request.messages.flatMap(message => typeof message.content === 'string' ? [] : message.content)
  for (const request of sent) {
    // One mark after the tools and instructions, and one that moves to the end of the conversation.
    assert.deepEqual(request.system.map(block => block.cache_control), [{ type: 'ephemeral' }])
    assert.deepEqual(blocks(request).filter(block => block.cache_control), [blocks(request).at(-1)])
    assert.deepEqual(blocks(request).at(-1)?.cache_control, { type: 'ephemeral' })
  }
  // Between batches nothing already sent changes, so the cache keeps matching.
  const before = keepScreenshots * 2 - 1
  assert.deepEqual(sent[before].messages.slice(0, 3).map(message => typeof message.content), ['string', 'string', 'object'])
  assert.equal(JSON.stringify(sent[before].messages.slice(0, -2)).replace(',"cache_control":{"type":"ephemeral"}', ''),
    JSON.stringify(sent[before - 1].messages).replace(',"cache_control":{"type":"ephemeral"}', ''))
  // Changing earlier messages also means sending none of the thinking that was tied to them.
  const thinking = (request: Sent) => blocks(request).filter(block => block.type === 'thinking').length
  assert.deepEqual([before, before + 1, before + 2].map(index => thinking(sent[index])), [before, 0, 1])
})

test('OpenAI, OpenAI-compatible, and Gemini tasks drop old screenshots in batches', async () => {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(chunk)).on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString())
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      if (request.url?.includes('streamGenerateContent')) {
        const calls = body.contents.flatMap((content: { parts: { functionResponse?: unknown }[] }) => content.parts).filter((part: { functionResponse?: unknown }) => part.functionResponse).length
        const part = calls < taken ? { functionCall: { id: 'call_' + calls, name: 'screenshot', args: {} } } : { text: 'Done' }
        response.end('data: ' + JSON.stringify({ candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }] }) + '\n\n')
        return
      }
      const calls = body.input.filter((item: { type?: string }) => item.type === 'function_call_output').length
      const item = calls < taken
        ? { type: 'function_call', id: 'fc_' + calls, call_id: 'call_' + calls, name: 'screenshot', arguments: '{}', status: 'completed' }
        : { type: 'message', id: 'msg_done', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done', annotations: [] }] }
      response.end('event: response.completed\ndata: ' + JSON.stringify({
        type: 'response.completed', sequence_number: 0,
        response: { id: 'resp_' + calls, object: 'response', status: 'completed', model: body.model, output: [item] },
      }) + '\n\n')
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const saved = { ...process.env }
  Object.assign(process.env, {
    OPENAI_API_KEY: 'fixture', OPENAI_BASE_URL: origin + '/v1', OPENBORG_COMPATIBLE_BASE_URL: origin + '/v1', GEMINI_API_KEY: 'fixture', GEMINI_BASE_URL: origin,
  })
  delete process.env.OPENBORG_COMPATIBLE_API_KEY
  try {
    // OpenAI takes a screenshot inside the tool result. The others get it in a message of its own. Gemini has its own format.
    for (const run of [runOpenAI, runCompatible, runGemini]) {
      const sent: unknown[] = []
      await run(task(sent))
      assertOldScreenshotsDropped(sent)
    }
  } finally {
    process.env = saved
    await new Promise(resolve => server.close(resolve))
  }
})

test('only a task in the private conversation is told to keep and read a notes file', () => {
  assert.ok(systemPrompt({ ...task([]), keepsNotes: true }).includes('Keep what it should know in /workspace/NOTES.md'))
  assert.ok(!systemPrompt(task([])).includes('NOTES.md'))
})
