import { GoogleGenAI, FinishReason, type Content, type Part, type GenerateContentResponseUsageMetadata } from '@google/genai'
import { availableTools, dropOldScreenshots, droppedScreenshot, systemPrompt, TaskTurnLimit, type ModelTurn } from './model-tools.ts'

export async function runGemini(turn: ModelTurn) {
  const api = new GoogleGenAI({
    // The SDK requires an API key. On OpenBorg Cloud the relay adds the real one and ignores this placeholder.
    apiKey: turn.cloud ? 'openborg-cloud' : process.env.GEMINI_API_KEY,
    vertexai: false,
    httpOptions: {
      baseUrl: turn.cloud?.base ?? process.env.GEMINI_BASE_URL, timeout: 60_000, retryOptions: { attempts: 1 },
      ...turn.cloud && { headers: { authorization: 'Bearer ' + turn.cloud.key } },
    },
  })
  const contents: Content[] = turn.history.map(({ role, content }) => ({
    role: role === 'assistant' ? 'model' : 'user', parts: [{ text: content }],
  }))
  const functionDeclarations = availableTools(turn).map(tool => ({
    name: tool.name, description: tool.description, parametersJsonSchema: tool.input_schema,
  }))
  const screenshots: (() => void)[] = []
  for (let round = 0; round < turn.maxTurns; round++) {
    turn.signal.throwIfAborted()
    const request = {
      model: turn.model, contents,
      config: {
        abortSignal: turn.signal, systemInstruction: systemPrompt(turn), maxOutputTokens: 4096,
        automaticFunctionCalling: { disable: true }, tools: [{ functionDeclarations }],
      },
    }
    await turn.beginCall(round, request, request.config.maxOutputTokens)
    const stream = await api.models.generateContentStream(request)
    const parts: Part[] = []
    let finish: FinishReason | undefined
    let usage: GenerateContentResponseUsageMetadata | undefined
    let model = turn.model
    for await (const chunk of stream) {
      const candidate = chunk.candidates?.[0]
      finish = candidate?.finishReason ?? finish
      usage = chunk.usageMetadata ?? usage
      model = chunk.modelVersion ?? model
      for (const part of candidate?.content?.parts ?? []) {
        if (part.text && !part.thought) turn.output(part.text)
        parts.push(part)
      }
    }
    if (usage?.promptTokenCount !== undefined) {
      const cached = usage.cachedContentTokenCount ?? 0
      const reasoning = usage.thoughtsTokenCount ?? 0
      await turn.reportUsage(round, {
        model,
        input: Math.max(0, usage.promptTokenCount - cached) + (usage.toolUsePromptTokenCount ?? 0),
        output: (usage.candidatesTokenCount ?? 0) + reasoning,
        cacheRead: cached, reasoning, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnclassified: 0,
      })
    }
    if (finish !== FinishReason.STOP) throw new Error('Gemini did not complete the response')
    const results: Part[] = []
    for (const part of parts) {
      const call = part.functionCall
      if (!call?.name) continue
      turn.signal.throwIfAborted()
      const result = await turn.tool(call.name, call.args ?? {})
      const functionResponse: NonNullable<Part['functionResponse']> = {
        name: call.name, id: call.id,
        response: { output: result.text || (result.image ? { $ref: 'desktop.jpg' } : 'No output') },
        parts: result.image ? [{ inlineData: { mimeType: 'image/jpeg', data: result.image, displayName: 'desktop.jpg' } }] : undefined,
      }
      if (result.image) screenshots.push(() => {
        functionResponse.response = { output: droppedScreenshot }
        functionResponse.parts = undefined
      })
      results.push({ functionResponse })
    }
    if (!results.length) return
    contents.push({ role: 'model', parts }, { role: 'user', parts: results })
    dropOldScreenshots(screenshots)
  }
  throw new TaskTurnLimit(turn.maxTurns)
}
