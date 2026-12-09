import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { chromium } from 'playwright-core'
import { ownerClient, waitFor } from './owner-client.mjs'

const origin = process.env.OPENBORG_ORIGIN ?? 'http://localhost:4080'
const owner = ownerClient(origin)
await owner.login()
const suffix = Date.now()
const [sender, recipient, outsider] = await Promise.all(['Coordinator', 'Worker', 'Unassigned'].map(name =>
  owner.request('/api/agents', { name: name + ' ' + suffix }, 201),
))
const browser = await chromium.launch()
try {
  const page = await browser.newPage()
  await page.goto(origin)
  await page.getByLabel('Owner password').fill(process.env.OPENBORG_PASSWORD)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('dialog', { name: 'Settings', exact: true }).getByRole('button', { name: 'Teamwork', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Teamwork' })
  const sections = ['Marketing ' + suffix, 'Coding ' + suffix]
  for (const section of sections) {
    await settings.getByLabel('Section name').fill(section)
    await settings.getByRole('button', { name: 'Add section' }).click()
    await settings.getByText(section, { exact: true }).first().waitFor()
  }
  await settings.getByRole('button', { name: 'Move ' + sections[1] + ' up' }).click()
  await settings.getByLabel('Coordinator', { exact: true }).selectOption(sender.id)
  await settings.getByLabel(sender.name + ' section').selectOption({ label: sections[1] })
  await settings.getByLabel('From', { exact: true }).selectOption(sender.id)
  await settings.getByLabel('To', { exact: true }).selectOption(recipient.id)
  await settings.getByLabel('Send messages').click()
  await settings.getByLabel('Delegate tasks').click()
  await waitFor(async () => (await owner.request('/api/teamwork')).grants.some(grant =>
    grant.sender === sender.id && grant.recipient === recipient.id && grant.message && grant.delegate), 'team grants')
  await settings.getByRole('button', { name: 'Close', exact: true }).click()
  const nav = page.getByRole('navigation', { name: 'Agents' })
  const grouped = nav.locator('section').filter({ has: page.locator('summary').filter({ hasText: sections[1] }) })
  const member = grouped.getByRole('button', { name: sender.name + ' Coordinator', exact: true })
  await grouped.locator('summary').click()
  await member.waitFor({ state: 'hidden' })
  await grouped.locator('summary').click()
  await member.click()
  const team = await owner.request('/api/teamwork')
  assert.equal(team.coordinator, sender.id)
  assert.deepEqual(team.sections.filter(section => sections.includes(section.name)).map(section => section.name), sections.toReversed())

  const base = '/api/agents/' + sender.id
  await owner.request(base + '/computer', { action: 'start' })
  await waitFor(async () => (await owner.request(base + '/computer')).status === 'running', 'sender computer')
  const prompt = 'Teamwork fixture ' + recipient.id + ' ' + outsider.id + '.'
  const delegated = (id, label) => waitFor(async () => {
    const run = (await owner.request(base + '/runs')).find(run => run.id === id)
    if (!run || ['queued', 'running'].includes(run.status)) return false
    assert.equal(run.status, 'completed', run.error)
    assert.match(run.output, /^Delegated task /)
    return true
  }, label)
  await delegated((await owner.request(base + '/runs', { prompt }, 201)).id, 'source task')
  await waitFor(async () => {
    const activity = await owner.request('/api/teamwork/' + recipient.id)
    assert.equal(activity.filter(item => item.kind === 'message').length, 1)
    const job = activity.find(item => item.kind === 'delegate')
    if (!job || ['queued', 'running'].includes(job.status)) return false
    assert.equal(job.sender, sender.id)
    assert.equal(job.status, 'completed')
    assert.equal(job.output, 'Delegated work is complete.')
    const run = (await owner.request('/api/agents/' + recipient.id + '/runs')).find(run => run.id === job.child_run)
    assert.equal(run?.agent_source, sender.name)
    return true
  }, 'delegated task')
  assert.deepEqual(await owner.request('/api/teamwork/' + outsider.id), [])
  await page.getByRole('button', { name: 'Team inbox', exact: true }).click()
  const inbox = page.getByRole('dialog', { name: 'Team inbox' })
  await inbox.getByText('The verified handoff message.', { exact: true }).waitFor()
  await inbox.getByText('Delegated work is complete.', { exact: true }).waitFor()

  // The same person reaches the agent through an MCP client, where it has the same team: the same task sent that
  // way is refused the outsider, messages the granted agent, and delegates to it.
  const key = await owner.request('/api/settings/mcp', { name: 'Teamwork fixture MCP ' + suffix, agents: [sender.id], scopes: ['chat'] }, 201)
  const client = new Client({ name: 'OpenBorg teamwork test', version: '1.0' })
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), {
      requestInit: { headers: { authorization: 'Bearer ' + key.token } },
    }))
    const sent = await client.callTool({ name: 'send_message', arguments: { agent_id: sender.id, prompt, request_id: randomUUID() } })
    assert.ok(!sent.isError, JSON.stringify(sent.content))
    await delegated(JSON.parse(sent.content[0].text).id, 'task sent over MCP')
  } finally {
    await client.close()
    await owner.response('/api/settings/mcp/' + key.id + '/revoke', {}, 204)
  }
  await waitFor(async () => {
    const activity = await owner.request('/api/teamwork/' + recipient.id)
    return activity.filter(item => item.kind === 'message').length === 2 &&
      activity.filter(item => item.kind === 'delegate' && item.status === 'completed').length === 2
  }, 'the message and delegated task sent over MCP')

  await owner.response('/api/teamwork', { action: 'grant', sender: sender.id, recipient: recipient.id, message: false, delegate: false }, 204)
  assert.equal((await owner.request('/api/teamwork')).grants.some(grant => grant.sender === sender.id), false)
  console.log('Verified sections, coordinator, granted delegation from the workspace and over MCP, denied access, idempotent messaging, and task results.')
} finally {
  await browser.close()
  for (const agent of [sender, recipient]) await owner.request('/api/agents/' + agent.id + '/computer', { action: 'stop' })
}
