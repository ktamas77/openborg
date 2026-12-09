import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { openaiFixture } from './openai-fixture.mjs'
import { geminiFixture } from './gemini-fixture.mjs'

function call(id, name, input) {
  return { type: 'tool_use', id, name, input }
}
let openaiCatalogReads = 0
let lostSlackRequests = 0
const slackSessions = new Map()
let reactionAttempts = 0
createServer(async (request, response) => {
  const browserWorkspace = /^Bearer xoxb-browser-workspace-([0-9]{13})$/.exec(request.headers.authorization ?? '')
  const primarySlack = request.headers.authorization === 'Bearer xoxb-approved-message-fixture' || browserWorkspace !== null
  if (request.method === 'GET' && request.url.startsWith('/v1/models')) {
    let catalog
    if (request.headers['x-api-key']) {
      catalog = { data: [{ id: 'claude-sonnet-4-6', created_at: '2026-02-17T00:00:00Z', display_name: 'Claude Sonnet 4.6' }], has_more: false }
    } else if (request.headers['x-goog-api-key']) {
      catalog = { models: [{ name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportedGenerationMethods: ['generateContent'] }] }
    } else if (request.headers.authorization === 'Bearer openrouter-fixture') {
      catalog = { data: [{
        id: 'openrouter/auto', name: 'OpenRouter Auto',
        architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['tools'],
      }] }
    } else if (request.headers.authorization === 'Bearer openborg-local') {
      catalog = { data: [{ id: 'fixture/model' }] }
    } else {
      catalog = { data: [{ id: 'gpt-6.2-sol', created: 10 }, { id: 'gpt-6.2-realtime', created: 20 }] }
      if (++openaiCatalogReads > 1) catalog.data.push({ id: 'gpt-6.3-fixture', created: 30 })
    }
    return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(catalog))
  }
  if (request.method === 'GET' && request.url === '/v1/language-models') {
    const model = { id: 'grok-4.7', input_modalities: ['text', 'image'], output_modalities: ['text'] }
    return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ models: [model] }))
  }
  if (request.method === 'GET' && request.url === '/slack/recovery-observations') {
    return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ lostSlackRequests }))
  }
  if (request.method === 'POST' && request.url === '/google/token') {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const form = new URLSearchParams(Buffer.concat(chunks).toString())
    if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'sheet-update-fixture-token' &&
        form.get('client_secret') === 'fixture-google-oauth-secret') {
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        access_token: 'sheet-update-access-fixture', scope: 'https://www.googleapis.com/auth/spreadsheets',
      }))
    }
    const verifier = form.get('code_verifier') ?? ''
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    if (form.get('code') !== 'google-code-fixture:' + challenge || form.get('grant_type') !== 'authorization_code' ||
        !/^[a-f0-9]{64}$/.test(verifier) ||
        form.get('client_secret') !== 'fixture-google-oauth-secret') {
      return response.writeHead(400).end()
    }
    return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      refresh_token: 'fixture-encrypted-google-refresh-token', scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
    }))
  }
  const google = new URL(request.url, 'http://fixture')
  if (decodeURIComponent(google.pathname) === '/google/sheets/sheet_workflow/values/Report!A1:B2') {
    if (request.headers.authorization !== 'Bearer sheet-update-access-fixture') return response.writeHead(401).end()
    if (request.method === 'GET') return response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ values: [['Total', 4]] }))
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const data = JSON.parse(Buffer.concat(chunks).toString())
    if (request.method !== 'PUT' || google.searchParams.get('valueInputOption') !== 'RAW' ||
        data.majorDimension !== 'ROWS' || JSON.stringify(data.values) !== JSON.stringify([['Total', 5]])) {
      return response.writeHead(400).end()
    }
    return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ updatedCells: 2 }))
  }
  const gemini = request.url.startsWith('/v1/models/gemini-3.8-flash:streamGenerateContent?')
  if (request.url === '/slack/auth.test' && request.method === 'POST') {
    const team = browserWorkspace ? 'T' + browserWorkspace[1] : {
      'Bearer xoxb-approved-message-fixture': 'T0123456789',
      'Bearer xoxb-second-workspace-fixture': 'T2222222222',
    }[request.headers.authorization]
    return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(team
      ? { ok: true, team_id: team }
      : { ok: false, error: 'invalid_auth' }))
  }
  if (!gemini && !['/v1/messages', '/v1/responses', '/slack/chat.postMessage', '/slack/agents.sessions.setStatus', '/slack/reactions.add'].includes(request.url)) return response.writeHead(404).end()
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const payload = JSON.parse(Buffer.concat(chunks).toString())
  if (request.url === '/slack/agents.sessions.setStatus') {
    const { channel_id, thread_ts, status, title, initiator_user_id } = payload
    if (!primarySlack || channel_id !== 'C0123456789' ||
        typeof thread_ts !== 'string' || !['processing', 'active'].includes(status) ||
        (status === 'processing' && (initiator_user_id !== 'U0123456789' || !title))) return response.writeHead(400).end()
    const previous = slackSessions.get(thread_ts)
    slackSessions.set(thread_ts, { status, processed: status === 'processing' || previous?.processed === true })
    return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
  }
  if (request.url === '/slack/reactions.add') {
    if (!primarySlack || payload.channel !== 'C0123456789' ||
        payload.timestamp !== '1795950000.000006' || payload.name !== 'tada') return response.writeHead(400).end()
    if (reactionAttempts++ === 0) return response.writeHead(429, { 'retry-after': '1' }).end()
    return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
  }
  if (request.url === '/slack/chat.postMessage') {
    const { channel, text, mrkdwn, link_names, unfurl_links, unfurl_media } = payload
    if (!primarySlack ||
        channel !== 'C0123456789' ||
        [mrkdwn, link_names, unfurl_links, unfurl_media].some(value => value !== false)) {
      return response.writeHead(400).end()
    }
    if (text.startsWith('OpenBorg\nConversation fixture web\n\n') && text.endsWith('Working…') && !payload.thread_ts ||
        text === 'Conversation reply web' && payload.thread_ts === '1795960000.000001' ||
        text === 'Conversation reply slack' && payload.thread_ts === '1795960000.000001' ||
        text.startsWith('MCP\nConversation fixture mcp\n\n') && !payload.thread_ts ||
        text === 'Conversation reply mcp' && payload.thread_ts === '1795960000.000001') {
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, ts: '1795960000.000001' }))
    }
    // A Slack task that ends with a question replies with what it did, the question, and its numbered answers.
    if (payload.thread_ts === '1795950000.000007') {
      if (text !== 'I checked both reports.\n\nWhich report should I send?\n1. The March report\n2. The April report') return response.writeHead(400).end()
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
    }
    if ((payload.thread_ts === '1795950000.000005' && text.endsWith(' cancelled.')) ||
        (payload.thread_ts === '1795950000.000004' && text.endsWith(' interrupted.'))) {
      const state = slackSessions.get(payload.thread_ts)
      if (!state?.processed || state.status !== 'active') return response.writeHead(400).end()
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
    }
    if (payload.thread_ts === '1795950000.000006' && text === 'Slack confirmed the reaction.') {
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, ts: '1795951000.000006' }))
    }
    // The reply of the Slack task that messaged another agent.
    if (payload.thread_ts === '1795950000.000008' && text.startsWith('Sent message ')) {
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
    }
    if (payload.thread_ts) {
      const expectedThread = text === 'Slack isolated reply' ? '1795950000.000003' : '1795950000.000001'
      if (!['Slack first reply', 'Slack continued reply', 'Slack isolated reply'].includes(text) ||
          payload.thread_ts !== expectedThread) return response.writeHead(400).end()
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        ok: true, ts: text === 'Slack first reply' ? '1795951000.000001' : '1795951000.000002',
      }))
    }
    if (!['OpenBorg approved message', 'OpenBorg lost Slack receipt', 'OpenBorg unconfirmed message', 'The scheduled sheet total is now 5.'].includes(text)) {
      return response.writeHead(400).end()
    }
    if (text === 'OpenBorg lost Slack receipt') {
      lostSlackRequests++
      // The provider received the request, but the dispatcher is killed before any reply.
      return
    }
    if (text === 'OpenBorg unconfirmed message') return response.writeHead(503).end()
    return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
  }
  if (gemini) return geminiFixture(payload, response)
  if (request.url === '/v1/responses') {
    if (payload.model === 'openrouter/auto' && request.headers.authorization !== 'Bearer openrouter-fixture') {
      return response.writeHead(401).end()
    }
    return openaiFixture(payload, response)
  }
  const { model, tools } = payload
  // A task from a Slack thread is the same agent at work as in the workspace: it is told to keep the same notes file
  // and can use the agent's team.
  if (tools.some(tool => tool.name === 'slack_react') && (!tools.some(tool => tool.name === 'team_inbox') ||
      !JSON.stringify(payload.system).includes('Keep what it should know in /workspace/NOTES.md'))) return response.writeHead(422).end()
  // OpenBorg marks the instructions and the end of the conversation for prompt caching. Refuse a request whose marks are
  // anywhere else, then read it as plain text the way the rest of this fixture expects.
  const blocks = payload.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
  const marked = blocks.filter(block => block.cache_control)
  if (!Array.isArray(payload.system) || payload.system.length !== 1 || payload.system[0].cache_control?.type !== 'ephemeral' ||
      marked.length !== 1 || marked[0] !== blocks.at(-1) || marked[0].cache_control.type !== 'ephemeral') return response.writeHead(422).end()
  payload.system = payload.system[0].text
  const messages = payload.messages.map(message => message.role === 'user' && Array.isArray(message.content) &&
    message.content.length === 1 && message.content[0].type === 'text' ? { ...message, content: message.content[0].text } : message)
  const last = messages.at(-1).content
  const promptIndex = messages.findLastIndex(message => message.role === 'user' && typeof message.content === 'string')
  const priorAssistantTurns = messages.slice(promptIndex + 1).filter(message => message.role === 'assistant').length
  const profileCheck = messages[promptIndex]?.content === 'Report the browser profile ID.'
  const monitoring = /^Check denied monitoring access for ([0-9a-f-]{36})\.$/.exec(messages[promptIndex]?.content)
  const slack = /^Propose (?:a|an) (Slack|lost-receipt Slack|unconfirmed Slack) message using ([0-9a-f-]{36})\.$/.exec(messages[promptIndex]?.content)
  const workflow = /^Run the report using Sheets ([0-9a-f-]{36}) and Slack ([0-9a-f-]{36})\.$/.exec(messages[promptIndex]?.content)
  const sheetOnly = /^Propose a Sheet update using ([0-9a-f-]{36})\.$/.exec(messages[promptIndex]?.content)
  const reportResource = 'sheet_workflow|Report!A1:B2'
  let block
  let progress
  let parts
  const [slackPrompt, reactions] = (messages[promptIndex]?.content ?? '').split('\n\nRecent emoji reactions from the Slack thread: ')
  const pull = /^Track example\/openborg-fixture #42 with ([a-f0-9-]{36})\.$/.exec(slackPrompt)
  const reschedule = /^Please (move|make|pause|resume) "([^"]+)" (.+)\.$/.exec(slackPrompt)
  const rename = /^Propose agent name (.+)\.$/.exec(slackPrompt)
  const keyEcho = slackPrompt === 'Run the split provider key fixture.'
  const echoedKey = keyEcho && (request.headers['x-api-key'] ||
    /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1])
  const teamwork = /^Teamwork fixture ([a-f0-9-]{36}) ([a-f0-9-]{36})\.$/.exec(slackPrompt)
  const teamMessage = /^Team message fixture ([a-f0-9-]{36})\.$/.exec(slackPrompt)
  if (slackPrompt === 'Run the longer task fixture.') {
    if (!payload.system.includes('default home and the system filesystem are read-only') ||
        !payload.system.includes('private /workspace') || !payload.system.includes('set HOME for that command') ||
        !payload.system.includes('Check available tools before promising to use them') ||
        !payload.system.includes('Keep what it should know in /workspace/NOTES.md')) return response.writeHead(422).end()
    block = priorAssistantTurns < 13 ? call('toolu_longer_' + priorAssistantTurns, 'list_routines', {})
      : { type: 'text', text: 'Completed after thirteen tool turns.' }
  } else if (slackPrompt === 'Run the endless task fixture.') {
    // Never finishes on its own, so only a task limit stops it.
    await new Promise(resolve => setTimeout(resolve, 400))
    block = call('toolu_endless_' + priorAssistantTurns, 'list_routines', {})
  } else if (slackPrompt === 'Run the checklist fixture.') {
    // Works down a three-step list one step per turn and never finishes, so a two-turn limit stops it part way.
    if (!payload.system.includes('list the steps with the checklist tool') ||
        (priorAssistantTurns && last[0].content[0].text !== 'Checklist saved.')) return response.writeHead(422).end()
    block = call('toolu_checklist_' + priorAssistantTurns, 'checklist', { items: ['Open the report', 'Fill in the totals', 'Send the summary'].map((text, index) => ({
      text, status: index < priorAssistantTurns ? 'done' : index === priorAssistantTurns ? 'in_progress' : 'pending',
    })) })
  } else if (slackPrompt === 'Continue the previous task from where it stopped.') {
    const [asked, stopped] = messages.slice(Math.max(promptIndex - 2, 0), promptIndex)
    const note = '(This task stopped at its limit before it was finished.)'
    const reply = String(stopped?.content)
    if (asked?.content === 'Run the endless task fixture.' && reply.endsWith(note)) block = { type: 'text', text: 'Continued after the limit.' }
    else if (asked?.content === 'Run the checklist fixture.' &&
        reply.endsWith(note + '\nIts checklist when it stopped:\n[x] Open the report\n[~] Fill in the totals\n[ ] Send the summary')) {
      block = { type: 'text', text: 'Continued from the checklist.' }
    } else return response.writeHead(422).end()
  } else if (slackPrompt === 'Stream a reply in two parts.') {
    block = { type: 'text', text: '' }
    parts = ['First part of the stream. ', 'Second part of the stream.']
  } else if (slackPrompt === 'Show the agent pointer fixture.') {
    if (!priorAssistantTurns) block = call('toolu_pointer_open', 'web', { url: 'http://openborg.test/' })
    else if (priorAssistantTurns === 1) block = call('toolu_pointer_web', 'web', { action: 'click', selector: 'h1' })
    else if (priorAssistantTurns === 2) block = call('toolu_pointer_desktop', 'click', { x: 170, y: 210 })
    else {
      await new Promise(resolve => setTimeout(resolve, 600))
      block = { type: 'text', text: 'Agent clicks completed.' }
    }
  } else if (slackPrompt === 'Show the formatted reply fixture.') {
    if (!priorAssistantTurns) {
      progress = 'Looking up the sample listings.'
      block = call('toolu_formatted', 'shell', { command: 'pwd' })
    } else {
      block = { type: 'text', text: [
        '### Sample listings',
        '',
        '| Model | Price |',
        '| --- | --- |',
        '| MacBook Pro | **320,000 Ft** |',
        '',
        '- See [the source](https://example.com/listings).',
        '',
        '![Remote image](https://example.com/pixel.png)',
        '',
        '<img src="https://example.com/raw-pixel.png">',
        '',
        '[Blocked link](javascript:alert%281%29)',
      ].join('\n') }
    }
  } else if (teamwork) {
    if (!tools.some(tool => tool.name === 'message_agent') || !tools.some(tool => tool.name === 'delegate_task') ||
        !payload.system.includes('designated you as coordinator')) return response.writeHead(422).end()
    const content = 'The verified handoff message.'
    if (!priorAssistantTurns) block = call('toolu_team_denied', 'message_agent', { recipient: teamwork[2], content })
    else if (priorAssistantTurns === 1 && last[0].content[0].text.includes('not granted')) {
      block = call('toolu_team_message', 'message_agent', { recipient: teamwork[1], content })
    } else if (priorAssistantTurns === 2 && last[0].content[0].text.startsWith('Sent message')) {
      block = call('toolu_team_retry', 'message_agent', { recipient: teamwork[1], content })
    } else if (priorAssistantTurns === 3 && last[0].content[0].text.startsWith('Already recorded')) {
      block = call('toolu_team_delegate', 'delegate_task', { recipient: teamwork[1], content: 'Finish the teamwork fixture.' })
    } else block = { type: 'text', text: last[0].content[0].text }
  } else if (teamMessage) {
    // Sent from a Slack thread: the agent has the same team there as in the workspace.
    if (!tools.some(tool => tool.name === 'message_agent')) return response.writeHead(422).end()
    block = priorAssistantTurns ? { type: 'text', text: last[0].content[0].text }
      : call('toolu_team_from_slack', 'message_agent', { recipient: teamMessage[1], content: 'A message sent for a Slack task.' })
  } else if (/^Delegated by .*:\nFinish the teamwork fixture\.$/.test(slackPrompt)) {
    // Another agent gave this task, so there is no person to put a question to.
    if (tools.some(tool => tool.name === 'ask_question')) return response.writeHead(422).end()
    block = { type: 'text', text: 'Delegated work is complete.' }
  } else if (slackPrompt === 'Run the question fixture.') {
    // Asks with too few answers once, then says what it did and asks properly. The task ends at the question.
    const refusal = 'Send one question of up to 300 characters and two to four options of up to 80 characters each.'
    if (!tools.some(tool => tool.name === 'ask_question') || !payload.system.includes('ask with the ask_question tool') ||
        (priorAssistantTurns && last[0].content[0].text !== refusal)) return response.writeHead(422).end()
    if (priorAssistantTurns) progress = 'I checked both reports.'
    block = call('toolu_question_' + priorAssistantTurns, 'ask_question', {
      question: 'Which report should I send?', options: ['The March report', 'The April report'].slice(priorAssistantTurns ? 0 : 1),
    })
  } else if (slackPrompt === 'The April report') {
    // The answer to the question fixture. The task that gets it is shown the question it answers.
    if (messages[promptIndex - 1]?.content !== 'I checked both reports.\n\n(You ended this task by asking:)\nWhich report should I send?\n1. The March report\n2. The April report') {
      return response.writeHead(422).end()
    }
    block = { type: 'text', text: 'Sending the April report.' }
  } else if (/^Check the shared folder: (write|read|off)\.$/.test(slackPrompt)) {
    // The prompt names what the agent should have been told about the shared folder. A task that was told otherwise fails.
    const told = payload.system.includes('/shared') ? payload.system.includes('You can read and change it.') ? 'write'
      : payload.system.includes('You can read it but not change it.') ? 'read' : 'unclear'
      : payload.system.includes('this computer does not have it') ? 'off' : 'unclear'
    if (slackPrompt !== 'Check the shared folder: ' + told + '.') return response.writeHead(422).end()
    block = { type: 'text', text: 'The shared folder is ' + told + '.' }
  } else if (slackPrompt === 'Run the routine question fixture.') {
    // A routine runs with nobody there to answer.
    if (tools.some(tool => tool.name === 'ask_question') || payload.system.includes('ask_question')) return response.writeHead(422).end()
    block = { type: 'text', text: 'A routine has nobody to ask.' }
  } else if (keyEcho) {
    if (echoedKey !== 'test-only') return response.writeHead(401).end()
    block = { type: 'text', text: '' }
  } else if (pull) {
    if (!tools.some(tool => tool.name === 'github')) return response.writeHead(422).end()
    block = priorAssistantTurns ? { type: 'text', text: last[0].content[0].text }
      : call('toolu_pull', 'github', {
        connection: pull[1], repository: 'example/openborg-fixture', operation: 'track_pull_request', number: 42,
      })
  } else if (reschedule) {
    const [, verb, name, request] = reschedule
    if (!tools.some(tool => tool.name === 'list_routines') || !tools.some(tool => tool.name === 'propose_routine_update')) {
      return response.writeHead(422).end()
    }
    if (!priorAssistantTurns) block = call('toolu_routines', 'list_routines', { name })
    else if (priorAssistantTurns === 1) {
      const { now, routines } = JSON.parse(last[0].content[0].text)
      const item = routines.find(routine => routine.name === name)
      if (!item) block = { type: 'text', text: 'I could not find that routine.' }
      else {
        const edit = /^to weekends at 10:30 AM New York time, and call it "([^"]+)"$/.exec(request)
        const when = new Date(now)
        if (request.endsWith('next Monday at 1 PM UTC')) {
          when.setUTCDate(when.getUTCDate() + ((8 - when.getUTCDay()) % 7 || 7))
          when.setUTCHours(13, 0, 0, 0)
        } else when.setUTCDate(when.getUTCDate() + 7)
        const changes = verb === 'pause' || verb === 'resume' ? { paused: verb === 'pause' }
          : verb === 'make' ? { schedule: { kind: 'once', when: when.toISOString() } }
          : edit ? { name: edit[1], schedule: { kind: 'cron', cron: '30 10 * * 0,6', timezone: 'America/New_York' } }
          : { schedule: { kind: 'cron', cron: '0 9 * * 1-5', timezone: 'America/New_York' } }
        block = call('toolu_routine_edit', 'propose_routine_update', { routine: item.id, ...changes })
      }
    } else block = { type: 'text', text: last[0].content[0].text }
  } else if (slackPrompt === 'Propose a background routine.') {
    block = priorAssistantTurns ? { type: 'text', text: last[0].content[0].text }
      : call('toolu_routine', 'propose_routine', {
        name: 'Proposed morning review', prompt: 'Read the workspace report.', kind: 'cron', cron: '30 4 * * *', timezone: 'UTC',
      })
  } else if (rename) {
    if (!tools.some(tool => tool.name === 'propose_agent_name')) return response.writeHead(422).end()
    block = priorAssistantTurns ? { type: 'text', text: last[0].content[0].text }
      : call('toolu_agent_rename', 'propose_agent_name', { name: rename[1] })
  } else if (slackPrompt === 'Slack react fixture') {
    if (!tools.some(tool => tool.name === 'slack_react')) return response.writeHead(422).end()
    const previous = priorAssistantTurns ? last[0].content[0].text : ''
    if (priorAssistantTurns === 1 && !previous.startsWith('Slack rejected the reaction.')) return response.writeHead(422).end()
    if (priorAssistantTurns === 2 && previous !== 'Slack confirmed the reaction.') return response.writeHead(422).end()
    block = priorAssistantTurns === 2 ? { type: 'text', text: previous }
      : call('toolu_react_' + priorAssistantTurns, 'slack_react', { emoji: 'tada' })
  } else if (['Slack recovery fixture', 'Slack stop fixture'].includes(slackPrompt)) {
    if (priorAssistantTurns) return
    block = call('toolu_slack_recovery', 'shell', { command: 'true' })
  } else if (slackPrompt === 'Budget reservation fixture') {
    await new Promise(resolve => setTimeout(resolve, 7500))
    block = { type: 'text', text: 'Budget fixture completed.' }
  } else if (slackPrompt === 'Budget quick fixture') {
    block = { type: 'text', text: 'Budget fixture completed.' }
  } else if (slackPrompt?.startsWith('Conversation fixture ')) {
    const from = slackPrompt.split(' ').at(-1)
    const earlier = messages.slice(0, promptIndex).map(item => item.content)
    // An agent has one conversation. Each task reads the ones before it, whether they came from the workspace, the
    // Slack channel, or an MCP client, and whether or not the conversation was being published to Slack at the time.
    const order = ['private', 'web', 'slack', 'mcp', 'after']
    const expected = order.slice(0, order.indexOf(from))
    if (!order.includes(from) || JSON.stringify(earlier) !== JSON.stringify(expected.flatMap(source =>
      ['Conversation fixture ' + source, 'Conversation reply ' + source]))) return response.writeHead(422).end()
    // Every one of them is told to keep notes and can use the agent's team.
    if (!payload.system.includes('Keep what it should know in /workspace/NOTES.md') ||
        !tools.some(tool => tool.name === 'team_inbox')) return response.writeHead(422).end()
    if (from === 'web') await new Promise(resolve => setTimeout(resolve, 3300))
    block = { type: 'text', text: 'Conversation reply ' + from }
  } else if (['Slack first fixture', 'Slack continued fixture', 'Slack isolated fixture'].includes(slackPrompt)) {
    // Reactions belong to a thread. The conversation belongs to the agent: the first Slack task reads the workspace
    // tasks before it, a reply in its thread reads it, and so does a task from another thread.
    const earlier = messages.slice(0, promptIndex).map(item => item.content).filter(item => typeof item === 'string')
    const fromSlack = earlier.filter(item => item.startsWith('Slack '))
    const readsEarlier = slackPrompt === 'Slack first fixture' ? earlier.length > fromSlack.length
      : slackPrompt === 'Slack continued fixture' ? fromSlack.includes('Slack first fixture') && fromSlack.includes('Slack first reply')
      : fromSlack.length > 0
    if ((slackPrompt === 'Slack continued fixture' ? reactions !== ':thumbsup:' : !!reactions) || !readsEarlier) return response.writeHead(422).end()
    block = { type: 'text', text: slackPrompt.replace('fixture', 'reply') }
  } else if (workflow || sheetOnly) {
    if (!tools.some(tool => tool.name === 'google_sheets_update')) return response.writeHead(422).end()
    const previous = priorAssistantTurns ? last[0].content[0].text : ''
    const sheet = (workflow ?? sheetOnly)[1]
    if (sheetOnly) block = priorAssistantTurns ? { type: 'text', text: previous }
      : call('toolu_sheet', 'google_sheets_update', { connection: sheet, resource: reportResource, rows: [['Total', 5]] })
    else if (!priorAssistantTurns) {
      block = call('toolu_sheet_read', 'google_sheets', { connection: sheet, resource: reportResource, operation: 'read_values' })
    } else if (priorAssistantTurns === 1 && previous.includes('"rows":[["Total",4]]')) {
      block = call('toolu_sheet_write', 'google_sheets_update', { connection: sheet, resource: reportResource, rows: [['Total', 5]] })
    } else if (priorAssistantTurns === 2 && previous === 'Google Sheets confirmed the update.') {
      block = call('toolu_workflow_slack', 'slack_send', { connection: workflow[2], channel: 'C0123456789', text: 'The scheduled sheet total is now 5.' })
    } else if (priorAssistantTurns === 3 && previous === 'Slack confirmed delivery.') {
      block = { type: 'text', text: 'Sheet updated and Slack confirmed.' }
    } else return response.writeHead(422).end()
  } else if (slack) {
    if (!tools.some(tool => tool.name === 'slack_send')) block = { type: 'text', text: 'Slack send is unavailable.' }
    else if (!priorAssistantTurns) {
      const text = slack[1] === 'lost-receipt Slack' ? 'OpenBorg lost Slack receipt'
        : slack[1] === 'unconfirmed Slack' ? 'OpenBorg unconfirmed message' : 'OpenBorg approved message'
      block = call('toolu_slack', 'slack_send', { connection: slack[2], channel: 'C0123456789', text })
    }
    else block = { type: 'text', text: last[0].content[0].text }
  } else if (messages[promptIndex]?.content === 'Start the emergency stop fixture.') {
    block = priorAssistantTurns ? { type: 'text', text: 'The command finished.' }
      : call('toolu_halt', 'shell', { command: 'touch /workspace/halt-started && sleep 15 && touch /workspace/halt-finished' })
  } else if (messages[promptIndex]?.content === 'Check whether GitHub is available.') {
    if (/BEGIN (?:RSA )?PRIVATE KEY/.test(JSON.stringify(payload))) return response.writeHead(422).end()
    block = { type: 'text', text: tools.some(tool => tool.name === 'github') ? 'GitHub is available.' : 'GitHub is unavailable.' }
  } else if (monitoring) {
    if (JSON.stringify(payload).includes('cloud-token-smoke-secret')) return response.writeHead(422).end()
    if (!tools.some(tool => tool.name === 'digitalocean')) block = { type: 'text', text: 'DigitalOcean is unavailable.' }
    else if (!priorAssistantTurns) block = call('toolu_droplet', 'digitalocean', { connection: monitoring[1], resource: '9999', operation: 'droplet' })
    else block = { type: 'text', text: last[0].content[0].text }
  } else if (!priorAssistantTurns) {
    block = call('toolu_web', 'web', { url: 'http://openborg.test/' })
  } else if (profileCheck) {
    const marker = /Browser profile [0-9a-f-]{36}/.exec(last[0].content[0].text)?.[0]
    if (!marker) return response.writeHead(422).end()
    block = { type: 'text', text: marker }
  } else if (priorAssistantTurns === 1) {
    const text = last[0].content[0].text
    if (!text.includes('OpenBorg Fixture')) return response.writeHead(422).end()
    block = call('toolu_shell', 'shell', { command: "printf 'OpenBorg Fixture\n' > /workspace/report.txt && cat /workspace/report.txt" })
  } else if (priorAssistantTurns === 2) {
    if (!last[0].content[0].text.includes('OpenBorg Fixture')) return response.writeHead(422).end()
    block = call('toolu_screen', 'screenshot', {})
  } else {
    if (last[0].content[0].source?.media_type !== 'image/jpeg' || last[0].content[0].source.data.length < 100) {
      return response.writeHead(422).end()
    }
    block = { type: 'text', text: 'OpenBorg Fixture saved to /workspace/report.txt.' }
  }
  const event = (type, body) => response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...body }) + '\n\n')
  const tool = block.type === 'tool_use'
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  event('message_start', { message: { id: 'msg_smoke', type: 'message', role: 'assistant', content: [], stop_reason: null, stop_sequence: null, model, usage: { input_tokens: 1, output_tokens: 0 } } })
  if (progress) {
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: progress } })
    event('content_block_stop', { index: 0 })
  }
  const index = progress ? 1 : 0
  event('content_block_start', { index, content_block: { ...block, ...(tool ? { input: {} } : { text: '' }) } })
  if (echoedKey) {
    for (const text of ['Before ' + echoedKey.slice(0, 4), echoedKey.slice(4) + ' after.']) {
      event('content_block_delta', { index, delta: { type: 'text_delta', text } })
    }
  } else if (parts) {
    for (const [position, text] of parts.entries()) {
      // The pause leaves time to see the first part before the reply is complete.
      if (position) await new Promise(resolve => setTimeout(resolve, 4000))
      event('content_block_delta', { index, delta: { type: 'text_delta', text } })
    }
  } else {
    event('content_block_delta', { index, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } })
  }
  event('content_block_stop', { index })
  event('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
  event('message_stop', {})
  response.end()
}).listen(8080, '0.0.0.0')
