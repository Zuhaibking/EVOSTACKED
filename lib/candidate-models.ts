/**
 * Which model designs which candidate. Each direction has its own slot, so one weak or
 * unavailable model does not shape all three designs.
 *
 * A slot can be changed without touching code:
 *   EVOSTACK_MODEL_MINIMALIST / EVOSTACK_MODEL_EDITORIAL / EVOSTACK_MODEL_VIVID = "provider/model-id"
 * The provider must be one lib/models.ts implements and its key must be set. Nothing outside
 * OpenAI runs unless a slot names it. Server-only: reads provider keys' presence, never values.
 */
import { SERVER_MODELS, type ProviderModel } from './ai-provider'
import type { VariantId } from './tournament'

export type ReasoningEffort = 'low' | 'medium' | 'high'
export type CandidateSlot = ProviderModel & { effort?: ReasoningEffort }

const openai = (id: string, name: string, effort?: ReasoningEffort): CandidateSlot => ({ id, name, provider: 'OpenAI', providerId: 'openai', effort })

/** Availability of every id was confirmed with live requests on 2026-12-27. */
const DEFAULT_SLOTS: Record<VariantId, CandidateSlot> = {
  minimal: openai('gpt-6-luna', 'GPT-6 Luna', 'medium'),
  rich: openai('gpt-6.2-sol', 'GPT-6.2 Sol', 'low'),
  playful: openai('gpt-6.1-terra', 'GPT-6.1 Terra', 'low'),
}

const SLOT_ENV: Record<VariantId, string> = {
  minimal: 'EVOSTACK_MODEL_MINIMALIST',
  rich: 'EVOSTACK_MODEL_EDITORIAL',
  playful: 'EVOSTACK_MODEL_VIVID',
}

const PROVIDER_KEYS: Record<string, string> = {
  openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', google: 'GOOGLE_GENERATIVE_AI_API_KEY', mistral: 'MISTRAL_API_KEY',
  groq: 'GROQ_API_KEY', togetherai: 'TOGETHER_API_KEY', fireworks: 'FIREWORKS_API_KEY', xai: 'XAI_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY', nvidia: 'NVIDIA_API_KEY',
}

type Env = Record<string, string | undefined>
const warned = new Set<string>()

/** The model configured for one direction; a bad setting is reported and the default is used. */
export function candidateSlot(id: VariantId, env: Env = process.env): CandidateSlot {
  const setting = env[SLOT_ENV[id]]?.trim()
  if (!setting) return DEFAULT_SLOTS[id]
  const split = setting.indexOf('/')
  const providerId = setting.slice(0, split).toLowerCase()
  const modelId = setting.slice(split + 1)
  const problem = split < 1 || !modelId ? 'expected "provider/model-id"'
    : !PROVIDER_KEYS[providerId] ? `unknown provider "${providerId}"`
      : !env[PROVIDER_KEYS[providerId]]?.trim() ? `${PROVIDER_KEYS[providerId]} is not set` : ''
  if (!problem) return { id: modelId, name: modelId, provider: providerId, providerId }
  if (!warned.has(setting)) {
    warned.add(setting)
    console.warn(`[models] ${SLOT_ENV[id]} ignored: ${problem}. Using ${DEFAULT_SLOTS[id].id}.`)
  }
  return DEFAULT_SLOTS[id]
}

const variants = Object.keys(DEFAULT_SLOTS) as VariantId[]

/** Models the server may run because a candidate slot names them. */
export function isCandidateModel(model: { id: string; providerId: string }, env: Env = process.env): boolean {
  return variants.some((id) => [candidateSlot(id, env), DEFAULT_SLOTS[id]].some((slot) => slot.id === model.id && slot.providerId === model.providerId))
}

/** The direction's own model first, then the general server models. */
export function candidateAttempts(id: VariantId, env: Env = process.env): CandidateSlot[] {
  const all = [candidateSlot(id, env), ...SERVER_MODELS]
  return all.filter((slot, i) => all.findIndex((other) => other.id === slot.id && other.providerId === slot.providerId) === i)
}
