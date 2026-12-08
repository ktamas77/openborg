import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checklistItems, checklistText } from '../apps/control/checklist.ts'

test('a checklist keeps bounded steps and reads as marked lines', () => {
  const items = checklistItems.parse([
    { text: ' Open the report ', status: 'done' }, { text: 'Fill in the totals', status: 'in_progress' }, { text: 'Send the summary', status: 'pending' },
  ])
  assert.equal(items[0].text, 'Open the report')
  assert.equal(checklistText(items), '[x] Open the report\n[~] Fill in the totals\n[ ] Send the summary')
  assert.deepEqual(checklistItems.parse([]), [], 'An empty list clears the checklist')
  const step = { text: 'Step', status: 'pending' }
  for (const invalid of [undefined, 'Open the report', [{ text: '', status: 'done' }], [{ text: 'x'.repeat(201), status: 'done' }],
    [{ text: 'Step', status: 'finished' }], [{ text: 'Step' }], Array(31).fill(step)]) {
    assert.ok(!checklistItems.safeParse(invalid).success, JSON.stringify(invalid)?.slice(0, 60))
  }
  assert.ok(checklistItems.safeParse(Array(30).fill(step)).success)
})
