import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clipboardLimit, clipboardRequest, clipboardText } from '../apps/control/clipboard.ts'

test('clipboard text keeps its limit, rejects null characters, and fits the request size when escaped', () => {
  assert.ok(clipboardText.safeParse('árvíztűrő tükörfúrógép 🙂\nsecond line').success)
  assert.ok(clipboardText.safeParse('').success, 'Empty text clears the clipboard')
  assert.ok(!clipboardText.safeParse('a\0b').success)
  assert.ok(clipboardText.safeParse('x'.repeat(clipboardLimit)).success)
  assert.ok(!clipboardText.safeParse('x'.repeat(clipboardLimit + 1)).success)
  // A control character takes six bytes in JSON. The MCP request wraps the text in a JSON-RPC call.
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_clipboard', arguments: {
    agent_id: '00000000-0000-4000-8000-000000000000', text: '\u0001'.repeat(clipboardLimit),
  } } }
  assert.ok(Buffer.byteLength(JSON.stringify(call)) < clipboardRequest - 1024)
})
