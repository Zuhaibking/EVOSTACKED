import { hasOwnApiKey, SERVER_MODELS } from './ai-provider'
import type { LLMModel, LLMModelConfig } from './models'

export type ModelAttempt = {
  model: LLMModel
  config: LLMModelConfig
  /** true when this is not the model the caller asked for. */
  fallback: boolean
}

/**
 * Models to try for one server-side call, in order.
 *
 * A caller's own API key is never swapped for another model. On the server key the
 * requested model goes first and the provider's other server model follows, so one
 * model running out of quota does not fail repair, edits or discovery. Never another
 * provider; callers stop at the first authentication error (isAuthError).
 */
export function modelAttempts(
  model: LLMModel | null | undefined,
  config: LLMModelConfig | null | undefined,
): ModelAttempt[] {
  const requested = model && typeof model.id === 'string' ? model : null
  if (requested && hasOwnApiKey(config) && requested.providerId !== 'vertex') {
    return [{ model: requested, config: config ?? {}, fallback: false }]
  }
  const attempts: ModelAttempt[] = requested ? [{ model: requested, config: config ?? {}, fallback: false }] : []
  for (const next of SERVER_MODELS.filter((m) => m.id !== requested?.id)) {
    attempts.push({
      model: { ...next },
      config: {},
      fallback: true,
    })
  }
  return attempts
}

/** Short, key-free description of a provider failure for logs. */
export function providerErrorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? 'unknown error')
  return text.replace(/\b(sk-|AIza|AQ\.|nvapi-)[\w.*-]{6,}/g, '<key>').slice(0, 200)
}
