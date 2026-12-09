import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sharedAccess, sharedAccessSql, sharedExceeds, sharedFolderOn, type SharedAccess } from '../apps/control/workspace-files.ts'

test('a computer has too much of the shared folder only when it has more than its agent may have now', () => {
  const levels: SharedAccess[] = ['off', 'read', 'write']
  assert.deepEqual(sharedAccess.options, levels, 'The order of the levels is what the comparison rests on')
  // Rows are what the computer has, columns what the agent may have.
  const expected = [
    [false, false, false],
    [true, false, false],
    [true, true, false],
  ]
  for (const [row, has] of levels.entries()) {
    for (const [column, allowed] of levels.entries()) {
      assert.equal(sharedExceeds(has, allowed), expected[row][column], `a computer with ${has} when the agent may have ${allowed}`)
    }
  }
})

test('the folder is on until the owner turns it off, and off gives every agent nothing', () => {
  // Without a row the switch reads as on: an installation that upgrades has the folder, as a new one has.
  assert.equal(sharedFolderOn, 'COALESCE((SELECT enabled FROM shared_folder), true)')
  assert.equal(sharedAccessSql, `CASE WHEN ${sharedFolderOn} THEN agents.shared_folder ELSE 'off' END`)
})
