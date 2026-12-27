/**
 * Token usage and estimated cost of model calls. Token counts are what the provider reported for the
 * finished response; the cost is those counts at the list price below, so it is an estimate, not a bill.
 */
export type ModelUsage = { inputTokens: number; cachedInputTokens: number; outputTokens: number; calls: number; costUsd: number | null }

/** USD per 1M tokens, standard tier. Source: developers.openai.com/api/docs/pricing, read 2026-12-27. */
const PRICES: Record<string, { input: number; cached: number; output: number }> = {
  'gpt-6-luna': { input: 0.1, cached: 0.01, output: 0.5 },
  'gpt-6.1-terra': { input: 1, cached: 0.05, output: 5 },
  'gpt-6.2-sol': { input: 2, cached: 0.1, output: 10 },
  'gpt-4.1': { input: 2, cached: 0.5, output: 8 },
}

type ReportedUsage = {
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  inputTokenDetails?: { cacheReadTokens?: number }
}

/** Adds one response to a running total. A response without reported usage changes nothing. */
export function addUsage(total: ModelUsage | null, modelId: string, usage: ReportedUsage | null | undefined): ModelUsage | null {
  if (!usage || (!usage.inputTokens && !usage.outputTokens)) return total
  const inputTokens = usage.inputTokens ?? 0
  const outputTokens = usage.outputTokens ?? 0
  const cachedInputTokens = usage.inputTokenDetails?.cacheReadTokens ?? usage.cachedInputTokens ?? 0
  const price = PRICES[modelId]
  const cost = price
    ? ((inputTokens - cachedInputTokens) * price.input + cachedInputTokens * price.cached + outputTokens * price.output) / 1_000_000
    : null
  return {
    inputTokens: (total?.inputTokens ?? 0) + inputTokens,
    cachedInputTokens: (total?.cachedInputTokens ?? 0) + cachedInputTokens,
    outputTokens: (total?.outputTokens ?? 0) + outputTokens,
    calls: (total?.calls ?? 0) + 1,
    // One call with an unknown price makes the sum unknown; never show a partial cost as the total.
    costUsd: cost === null || total?.costUsd === null ? null : (total?.costUsd ?? 0) + cost,
  }
}

export function describeUsage(usage: ModelUsage | null | undefined): string {
  if (!usage) return 'usage not reported'
  const count = (n: number) => n.toLocaleString('en-US')
  const cost = usage.costUsd === null ? 'price unknown' : `about $${usage.costUsd.toFixed(4)}`
  return `${count(usage.inputTokens)} input + ${count(usage.outputTokens)} output tokens, ${cost}`
}
