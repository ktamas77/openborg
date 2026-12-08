import Anthropic from '@anthropic-ai/sdk'

import { availableTools, dropOldScreenshots, droppedScreenshot, systemPrompt, TaskTurnLimit, type ModelTurn } from './model-tools.ts'

// Claude bills a marked prefix it has already read at a fraction of the input price. One mark covers the tools and
// instructions, which never change in a task, and one moves to the end of the conversation on every turn.
const cached = { type: 'ephemeral' } as const

export async function runClaude(turn: ModelTurn, client?: Anthropic) {
  const api = client ?? new Anthropic({
    ...turn.cloud ? { apiKey: null, authToken: turn.cloud.key, baseURL: turn.cloud.base } : { apiKey: process.env.ANTHROPIC_API_KEY },
    timeout: 60000, maxRetries: 0,
  })
  let last: Anthropic.TextBlockParam | Anthropic.ToolResultBlockParam = { type: 'text', text: turn.history.at(-1)!.content, cache_control: cached }
  const messages: Anthropic.MessageParam[] = [...turn.history.slice(0, -1), { role: 'user', content: [last] }]
  const system: Anthropic.TextBlockParam[] = [{ type: 'text', text: systemPrompt(turn), cache_control: cached }]
  const tools = availableTools(turn)
  const screenshots: (() => void)[] = []
  for (let round = 0; round < turn.maxTurns; round++) {
    turn.signal.throwIfAborted()
    const request = { model: turn.model, system, max_tokens: 1800, tools, messages }
    await turn.beginCall(round, request, request.max_tokens)
    const stream = api.messages.stream(request, { signal: turn.signal })
    stream.on('text', delta => turn.output(delta))
    const response = await stream.finalMessage()
    const usage = response.usage
    if (usage) await turn.reportUsage(round, {
      model: response.model,
      input: usage.input_tokens,
      output: usage.output_tokens,
      cacheRead: usage.cache_read_input_tokens ?? 0,
      cacheWrite5m: usage.cache_creation?.ephemeral_5m_input_tokens ?? 0,
      cacheWrite1h: usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
      cacheWriteUnclassified: usage.cache_creation_input_tokens ?? 0,
      reasoning: 0,
    })
    const requests = response.content.filter(part => part.type === 'tool_use')
    if (!requests.length) {
      if (response.stop_reason === 'max_tokens') throw new Error('Claude reached its response limit')
      return
    }
    const results: Anthropic.ToolResultBlockParam[] = []
    for (const request of requests) {
      turn.signal.throwIfAborted()
      const result = await turn.tool(request.name, request.input as Record<string, unknown>)
      const block: Anthropic.ToolResultBlockParam = {
        type: 'tool_result', tool_use_id: request.id,
        content: result.image
          ? [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: result.image } }]
          : [{ type: 'text', text: result.text || 'No output' }],
      }
      if (result.image) screenshots.push(() => { block.content = [{ type: 'text', text: droppedScreenshot }] })
      results.push(block)
    }
    messages.push({ role: 'assistant', content: response.content }, { role: 'user', content: results })
    delete last.cache_control
    last = results.at(-1)!
    last.cache_control = cached
    // A model that thinks ties each thinking block to the messages before it and can refuse a request whose earlier
    // messages changed. Sending none of the thinking blocks is the accepted way to change them.
    if (dropOldScreenshots(screenshots)) for (const message of messages) {
      if (message.role === 'assistant' && Array.isArray(message.content)) {
        message.content = message.content.filter(part => part.type !== 'thinking' && part.type !== 'redacted_thinking')
      }
    }
  }
  throw new TaskTurnLimit(turn.maxTurns)
}
