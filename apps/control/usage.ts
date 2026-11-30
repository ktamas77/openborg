import type { Provider } from './providers.ts'

export type ProviderUsage = {
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
  cacheWriteUnclassified: number
  reasoning: number
  billedUsdTicks?: number
}

// Standard USD per million tokens, checked 2026-11-29. The latest provider invoice is authoritative.
const standardRates: Record<Provider, Record<string, readonly [number, number, number, number?, number?]>> = {
  anthropic: {
    'claude-sonnet-4-6': [3, 15, 0.30, 3.75, 6],
    'claude-sonnet-5-5': [2, 10, 0.10, 2.50, 4],
    'claude-opus-5-5': [4, 20, 0.20, 5, 8],
    'claude-opus-4-8': [5, 25, 0.50, 6.25, 10],
  },
  openai: {
    'gpt-6.2-sol': [2, 10, 0.10],
    'gpt-6.2-astra': [8, 40, 0.40],
    'gpt-5.3-codex': [1.75, 14, 0.175],
  },
  xai: {},
  gemini: { 'gemini-3.8-flash': [0.75, 3.75, 0.075] },
  openrouter: {},
  compatible: {},
}

function modelRates(provider: Provider, model: string, now: Date) {
  if (!Object.hasOwn(standardRates[provider], model)) return
  return provider === 'gemini' && model === 'gemini-3.8-flash' && now >= new Date('2027-01-01')
    ? [1.50, 7.50, 0.15] as const : standardRates[provider][model]
}

export function estimateCallMicros(provider: Provider, model: string, request: unknown, maxOutput: number, now = new Date()) {
  const rates = modelRates(provider, model.replace(/-\d{4}-\d{2}-\d{2}$/, ''), now)
  if (!rates) return null
  // shortcut: conservative byte-based token estimate, add provider token counting when it is available without a charge.
  const input = Buffer.byteLength(JSON.stringify(request)) + 512
  const [standardInput, output, cacheRead, cacheWrite5m = 0, cacheWrite1h = 0] = rates
  return Math.ceil(input * Math.max(standardInput, cacheRead, cacheWrite5m, cacheWrite1h) + maxOutput * output)
}

export function summarizeUsage(provider: Provider, usage: ProviderUsage, now = new Date()) {
  const cacheWrite = Math.max(usage.cacheWriteUnclassified, usage.cacheWrite5m + usage.cacheWrite1h)
  const model = usage.model.replace(/-\d{4}-\d{2}-\d{2}$/, '')
  const rates = modelRates(provider, model, now)
  const completePricing = rates && cacheWrite === usage.cacheWrite5m + usage.cacheWrite1h
  const billed = (provider === 'xai' || provider === 'openrouter') && usage.billedUsdTicks !== undefined &&
    Number.isSafeInteger(usage.billedUsdTicks) && usage.billedUsdTicks >= 0 ? usage.billedUsdTicks : undefined
  const estimatedMicros = billed !== undefined ? Math.round(billed / 10_000) : completePricing
    ? Math.round(usage.input * rates[0] + usage.output * rates[1] + usage.cacheRead * rates[2]
        + usage.cacheWrite5m * (rates[3] ?? 0) + usage.cacheWrite1h * (rates[4] ?? 0))
    : null
  return {
    inputTokens: usage.input + usage.cacheRead + cacheWrite, outputTokens: usage.output,
    cacheRead: usage.cacheRead, cacheWrite, reasoningTokens: usage.reasoning, estimatedMicros,
    rate: billed !== undefined ? { billedUsdTicks: billed }
      : completePricing ? { model, standardUsdPerMillion: rates, asOf: '2026-11-29' } : null,
  }
}
