import OpenAI from 'openai'
import type { Response, ResponseCreateParamsStreaming, ResponseInput } from 'openai/resources/responses/responses'
import { availableTools, dropOldScreenshots, droppedScreenshot, systemPrompt, TaskTurnLimit, type ModelTurn } from './model-tools.ts'

// On OpenBorg Cloud the relay token authenticates the machine and the relay adds the provider key.
function relayed(turn: ModelTurn, apiKey?: string, baseURL?: string) {
  return turn.cloud ? { apiKey: turn.cloud.key, baseURL: turn.cloud.base + '/v1' } : { apiKey, baseURL }
}

export function runOpenAI(turn: ModelTurn) {
  return runResponses(turn, new OpenAI({ ...relayed(turn, process.env.OPENAI_API_KEY), timeout: 60000, maxRetries: 0 }), 'OpenAI')
}

export function runXAI(turn: ModelTurn) {
  const api = new OpenAI({
    ...relayed(turn, process.env.XAI_API_KEY, process.env.XAI_BASE_URL || 'https://api.x.ai/v1'),
    timeout: 60000, maxRetries: 0,
  })
  return runResponses(turn, api, 'xAI')
}

export function openRouterEndpoint() {
  return process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1'
}

export function runOpenRouter(turn: ModelTurn) {
  const api = new OpenAI({
    ...relayed(turn, process.env.OPENROUTER_API_KEY, openRouterEndpoint()), timeout: 60_000, maxRetries: 0,
    fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
  })
  return runResponses(turn, api, 'OpenRouter')
}

export function compatibleEndpoint(input: string, apiKey?: string) {
  const url = URL.parse(input)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Set OPENBORG_COMPATIBLE_BASE_URL to an HTTP or HTTPS base URL without credentials or a query')
  }
  if (apiKey && url.protocol !== 'https:') throw new Error('Set OPENBORG_COMPATIBLE_BASE_URL to HTTPS to use an API key')
  return url.href
}

export function runCompatible(turn: ModelTurn) {
  const apiKey = process.env.OPENBORG_COMPATIBLE_API_KEY || undefined
  const api = new OpenAI({
    ...turn.cloud ? relayed(turn) : { apiKey: apiKey ?? 'openborg-local', baseURL: compatibleEndpoint(process.env.OPENBORG_COMPATIBLE_BASE_URL ?? '', apiKey) },
    timeout: 60_000, maxRetries: 0,
    fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
  })
  return runResponses(turn, api, 'OpenAI-compatible')
}

async function runResponses(turn: ModelTurn, api: OpenAI, provider: 'OpenAI' | 'xAI' | 'OpenRouter' | 'OpenAI-compatible') {
  const input: ResponseInput = [...turn.history]
  const instructions = systemPrompt(turn)
  const screenshots: (() => void)[] = []
  for (let round = 0; round < turn.maxTurns; round++) {
    turn.signal.throwIfAborted()
    const request: ResponseCreateParamsStreaming = {
      model: turn.model, instructions, stream: true, store: false,
      // The model may ask for several tools in one turn, as Claude and Gemini do. They run in the order it gave them.
      max_output_tokens: 4096, parallel_tool_calls: true,
      include: provider === 'OpenAI' || provider === 'xAI' ? ['reasoning.encrypted_content'] : undefined,
      input,
      tools: availableTools(turn).map(tool => ({
        type: 'function', name: tool.name, description: tool.description, parameters: tool.input_schema, strict: false,
      })),
    }
    await turn.beginCall(round, request, 4096)
    const stream = await api.responses.create(request, { signal: turn.signal })

    let response: Response | undefined
    for await (const event of stream) {
      if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') turn.output(event.delta)
      if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
        response = event.response
      }
    }
    if (response?.usage) {
      const usage = response.usage as Response['usage'] & { cost_in_usd_ticks?: number; cost?: number | null }
      const cached = usage.input_tokens_details?.cached_tokens ?? 0
      await turn.reportUsage(round, {
        model: response.model,
        input: Math.max(0, usage.input_tokens - cached),
        output: usage.output_tokens,
        cacheRead: cached,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        cacheWriteUnclassified: 0,
        reasoning: usage.output_tokens_details?.reasoning_tokens ?? 0,
        billedUsdTicks: provider === 'OpenRouter'
          ? typeof usage.cost === 'number' && usage.cost >= 0 ? Math.round(usage.cost * 10_000_000_000) : undefined
          : usage.cost_in_usd_ticks,
      })
    }
    if (response?.status !== 'completed') throw new Error(provider + ' did not complete the response')
    for (const item of response.output) {
      if (item.type === 'message' || item.type === 'function_call' || (item.type === 'reasoning' && item.encrypted_content)) {
        input.push(item)
      }
    }
    const calls = response.output.filter(item => item.type === 'function_call')
    if (!calls.length) return
    const images: { type: 'input_image'; detail: 'auto'; image_url: string }[] = []
    for (const call of calls) {
      turn.signal.throwIfAborted()
      let parsed: unknown
      try { parsed = JSON.parse(call.arguments) } catch { parsed = undefined }
      const result = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? await turn.tool(call.name, parsed as Record<string, unknown>)
        : { text: 'Tool arguments must be a JSON object' }
      const image = result.image ? { type: 'input_image' as const, detail: 'auto' as const,
        image_url: 'data:image/jpeg;base64,' + result.image } : undefined
      if (image && provider !== 'OpenAI') images.push(image)
      const output: ResponseInput[number] & { type: 'function_call_output' } = {
        type: 'function_call_output', call_id: call.call_id,
        output: image && provider === 'OpenAI' ? [image] : result.text || (image ? 'Desktop screenshot attached below.' : 'No output'),
      }
      if (image && provider === 'OpenAI') screenshots.push(() => { output.output = droppedScreenshot })
      input.push(output)
    }
    if (images.length) {
      const attached: ResponseInput[number] & { role: 'user' } = { role: 'user', content: images }
      screenshots.push(() => { attached.content = droppedScreenshot })
      input.push(attached)
    }
    dropOldScreenshots(screenshots)
  }
  throw new TaskTurnLimit(turn.maxTurns)
}
