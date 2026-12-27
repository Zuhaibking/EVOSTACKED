/**
 * The one AI provider EvoStack uses with the server's key. Every server-key AI call (the three
 * design directions, judge, discovery, repair, edits, Inspect, backend blueprint) takes its
 * model from here. There is no cross-provider fallback: keys of other providers that happen to
 * be in the environment are ignored.
 *
 * Client-safe: names only, never key material.
 */
export type ProviderModel = { id: string; name: string; provider: string; providerId: string }

/** The only provider. Keys of other providers in the environment are never read. */
export const AI_PROVIDER = { id: 'openai', name: 'OpenAI', keyName: 'OPENAI_API_KEY' } as const

/**
 * PRIMARY designs all three directions and applies edits. BACKUP uses the same key: it runs the
 * short, time-limited calls (discovery, judge, blueprint) and steps in when the primary is out of
 * quota or overloaded. Ids must be in lib/models.json. Compared live on 2026-12-27 with the same
 * brief: GPT-4.1 overlapped text and needed build repairs, GPT-6.1 Terra was clean without any.
 * gpt-5, gpt-5-mini and o3 have been retired by OpenAI.
 */
export const PRIMARY_MODEL: ProviderModel = { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', provider: 'OpenAI', providerId: AI_PROVIDER.id }
export const BACKUP_MODEL: ProviderModel = { id: 'gpt-4.1', name: 'GPT-4.1', provider: 'OpenAI', providerId: AI_PROVIDER.id }
export const SERVER_MODELS: readonly ProviderModel[] = [PRIMARY_MODEL, BACKUP_MODEL]

export function hasOwnApiKey(config?: { apiKey?: string } | null): boolean {
  return typeof config?.apiKey === 'string' && config.apiKey.trim().length > 0
}

type ProviderFailure = { statusCode?: number; message?: string; lastError?: unknown }

/** The SDK wraps the real failure in a RetryError once it has retried. */
function rootError(error: unknown): ProviderFailure {
  const failure = (error && typeof error === 'object' ? error : { message: String(error ?? '') }) as ProviderFailure
  return failure.lastError && typeof failure.lastError === 'object' ? (failure.lastError as ProviderFailure) : failure
}

/** A rejected key fails for every model of the provider, so callers must stop instead of trying the next one. */
export function isAuthError(error: unknown): boolean {
  const { statusCode, message = '' } = rootError(error)
  return statusCode === 401 || statusCode === 403 || /api key not valid|api key expired|incorrect api key|api key is missing/i.test(message)
}

/** What went wrong and what to do about it, without key material. Null when it is not a provider failure. */
export function providerFailureMessage(error: unknown, modelName: string, providerId: string = AI_PROVIDER.id): string | null {
  const { statusCode, message = '' } = rootError(error)
  if (isAuthError(error)) return providerId === AI_PROVIDER.id
    ? `${AI_PROVIDER.name} rejected the API key. Check ${AI_PROVIDER.keyName} in .env.local, then restart the server.`
    : `${providerId} rejected the API key used for ${modelName}. Check it in .env.local, then restart the server.`
  if (statusCode === 429 || /quota|rate limit/i.test(message)) return `${modelName} has reached the request limit of your ${AI_PROVIDER.name} key. Check the plan and billing of that account, or wait a minute and retry.`
  if (statusCode === 503 || statusCode === 529 || /overloaded|high demand/i.test(message)) return `${modelName} is overloaded at ${AI_PROVIDER.name} right now. Try again in a few minutes.`
  if (statusCode === 404) return `${modelName} is not available to your ${AI_PROVIDER.name} key.`
  return null
}
