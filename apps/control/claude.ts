import Anthropic from '@anthropic-ai/sdk'

import { availableTools, systemPrompt, TaskTurnLimit, type ModelTurn } from './model-tools.ts'

export async function runClaude(turn: ModelTurn, client?: Anthropic) {
  const api = client ?? new Anthropic({
    ...turn.cloud ? { apiKey: null, authToken: turn.cloud.key, baseURL: turn.cloud.base } : { apiKey: process.env.ANTHROPIC_API_KEY },
    timeout: 60000, maxRetries: 0,
  })
  const messages: Anthropic.MessageParam[] = [...turn.history]
  const system = systemPrompt(turn)
  const tools = availableTools(turn)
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
      results.push({
        type: 'tool_result', tool_use_id: request.id,
        content: result.image
          ? [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: result.image } }]
          : [{ type: 'text', text: result.text || 'No output' }],
      })
    }
    messages.push({ role: 'assistant', content: response.content }, { role: 'user', content: results })
  }
  throw new TaskTurnLimit(turn.maxTurns)
}
