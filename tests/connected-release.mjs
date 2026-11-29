import assert from 'node:assert/strict'
import { ownerClient } from './owner-client.mjs'

export async function verifyConnectedWorkflow(request, automationId, { resource, rows, channel, message }) {
  const { automations, history } = await request('/api/automations')
  const automation = automations.find(item => item.id === automationId)
  assert.equal(automation?.kind, 'once', 'Select a one-time pilot automation')
  const occurrences = history.filter(item => item.automation_id === automationId)
  assert.equal(occurrences.length, 1, 'Expected one occurrence for the pilot automation')
  const [occurrence] = occurrences
  assert.equal(occurrence.source, 'schedule', 'The occurrence should have started from its schedule')
  assert.equal(occurrence.status, 'completed', 'The scheduled occurrence should finish')
  assert.equal(automation.next_run_at, null, 'The one-time schedule should be exhausted')
  const runs = await request('/api/agents/' + automation.agent_id + '/runs')
  const run = runs.find(item => item.id === occurrence.run_id)
  assert.equal(run?.status, 'completed', 'Expected a durable completed run')

  const tools = ['google_sheets', 'google_sheets_update', 'slack_send']
  assert.deepEqual(run.activity.filter(name => tools.includes(name)), tools,
    'Read Sheets, update Sheets, and send Slack once in that order')
  assert.ok(!run.review_reason, 'The workflow should have confirmed receipts for both writes')
  assert.equal(run.sheet_approval?.status, 'sent', 'Sheets should confirm the approved update')
  assert.ok(run.sheet_approval.resource === resource, 'The Sheets range should match the pilot')
  assert.deepEqual(run.sheet_approval.rows, rows, 'The approved cells should match the pilot')
  assert.equal(run.approval?.status, 'sent', 'Slack should confirm the approved message')
  assert.ok(run.approval.channel === channel && run.approval.message === message, 'The approved Slack destination and message should match the pilot')
  return run
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  assert.equal(args.length, 5,
    'Pass a one-time automation ID, spreadsheet resource, cells as JSON, Slack channel, and exact message')
  const [automation, resource, cells, channel, message] = args
  assert.ok(process.env.OPENBORG_PASSWORD && process.env.OPENBORG_ORIGIN, 'Set the disposable installation origin and owner password')
  const origin = new URL(process.env.OPENBORG_ORIGIN).origin
  assert.ok(origin.startsWith('https://') || /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin))
  const { login, request } = ownerClient(origin)
  await login()
  await verifyConnectedWorkflow(request, automation, { resource, rows: JSON.parse(cells), channel, message })
  console.log('Verified the scheduled occurrence, approved Sheets update, and approved Slack delivery in OpenBorg')
}
