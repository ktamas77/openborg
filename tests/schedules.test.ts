import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nextCron } from '../apps/control/schedules.ts'

test('cron keeps the configured local hour across daylight saving time', () => {
  const next = nextCron('0 8 * * *', 'Europe/Budapest', new Date('2026-03-28T07:00:00Z'))
  assert.equal(next.toISOString(), '2026-03-29T06:00:00.000Z')
  assert.throws(() => nextCron('0 8 * * *', 'Unknown/Zone', new Date()))
  assert.throws(() => nextCron('* * *', 'UTC', new Date()))
})

test('weekday and weekend repeats keep their local time over a daylight-saving change', () => {
  const timezone = 'America/New_York'
  assert.equal(nextCron('0 9 * * 1-5', timezone, new Date('2026-03-06T15:00:00Z')).toISOString(), '2026-03-09T13:00:00.000Z')
  assert.equal(nextCron('30 10 * * 0,6', timezone, new Date('2026-03-07T16:00:00Z')).toISOString(), '2026-03-08T14:30:00.000Z')
})
