import { isAuthError } from '@/lib/ai-provider'
import { identityGuard } from '@/lib/art-direction'
import { handleAPIError, createRateLimitResponse } from '@/lib/api-errors'
import { Duration } from '@/lib/duration'
import { modelAttempts, providerErrorText } from '@/lib/model-fallback'
import { addUsage, describeUsage } from '@/lib/model-usage'
import { getModelClient, hasOwnApiKey, LLMModel, LLMModelConfig, modelRejection, sanitizeModelParams } from '@/lib/models'
import { projectSpecSchema } from '@/lib/platform/types'
import { toPrompt } from '@/lib/prompt'
import ratelimit, { OWN_KEY_LIMIT_MULTIPLIER, rateLimitKey } from '@/lib/ratelimit'
import { requireUserId } from '@/lib/server-auth'
import { assertEditedFragment, assertGeneratedFragment, generatedFragmentSchema as schema } from '@/lib/schema'
import { Templates } from '@/lib/templates'
import { streamObject, LanguageModel, ModelMessage } from 'ai'

export const maxDuration = 300

const rateLimitMaxRequests = process.env.RATE_LIMIT_MAX_REQUESTS
  ? parseInt(process.env.RATE_LIMIT_MAX_REQUESTS)
  : 10
const ratelimitWindow = process.env.RATE_LIMIT_WINDOW
  ? (process.env.RATE_LIMIT_WINDOW as Duration)
  : '1d'

export async function POST(req: Request) {
  const authz = await requireUserId()
  if ('response' in authz) return authz.response
  const {
    messages,
    template,
    model,
    config = {},
    spec: rawSpec,
    candidateID,
    existingPaths,
  }: {
    messages: ModelMessage[]
    template: Templates
    model: LLMModel
    config: LLMModelConfig
    spec?: unknown
    candidateID?: unknown
    existingPaths?: unknown
  } = await req.json()

  const ownKey = hasOwnApiKey(config)
  const rejected = modelRejection(model, config)
  if (rejected) return rejected

  const limit = await ratelimit(
    rateLimitKey(req, authz.userId, ownKey),
    ownKey ? rateLimitMaxRequests * OWN_KEY_LIMIT_MULTIPLIER : rateLimitMaxRequests,
    ratelimitWindow,
  )

  if (limit) {
    return createRateLimitResponse(limit)
  }

  // Edits keep the project's discovery spec (business facts, required working forms);
  // a malformed spec degrades to a spec-less edit instead of failing the request.
  const spec = rawSpec == null ? null : projectSpecSchema.safeParse(rawSpec)
  const modelParams = sanitizeModelParams(config)
  const existing = Array.isArray(existingPaths) ? existingPaths.filter((path): path is string => typeof path === 'string') : []
  const system = toPrompt(template, spec && spec.success ? spec.data : null, existing.length > 0) + identityGuard(candidateID)

  // The requested model first, then the same provider's backup, so one model out of quota
  // cannot block every edit. A rejected key stops here. A model is only
  // replaced when it produced no output at all — never in the middle of a response.
  let lastError: unknown = new Error('No model is available for this request.')
  for (const attempt of modelAttempts(model, config)) {
    if (req.signal.aborted) break
    try {
      const stream = streamObject({
        model: getModelClient(attempt.model, attempt.config) as LanguageModel,
        schema,
        system,
        messages,
        maxRetries: 0, // do not retry on errors
        ...modelParams,
        abortSignal: req.signal,
        onError: () => {}, // reported through stream.object below
        onFinish: ({ usage }) => console.log(`[chat] ${attempt.model.id}: ${describeUsage(addUsage(null, attempt.model.id, usage))}`),
      })
      // Observe rejection while text is still streaming; the stream end reports validation
      // failures to the client before onFinish can create an incomplete project.
      const completed = stream.object.then((value) => (existing.length ? assertEditedFragment(value, existing) : assertGeneratedFragment(value)))
      void completed.catch(() => {})
      const text = stream.textStream[Symbol.asyncIterator]()
      const first = await text.next()
      if (first.done) {
        // Nothing was generated: surface the provider's own error and try the next model.
        await completed
        throw new Error('The model returned an empty response.')
      }
      if (attempt.fallback) console.warn(`[chat] ${model?.providerId}/${model?.id} unavailable — answered by ${attempt.model.providerId}/${attempt.model.id}`)
      const encoder = new TextEncoder()
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(encoder.encode(first.value)) },
        async pull(controller) {
          try {
            const next = await text.next()
            if (!next.done) return controller.enqueue(encoder.encode(next.value))
            await completed
            controller.close()
          } catch (error) {
            console.warn(`[chat] ${attempt.model.providerId}/${attempt.model.id} returned an unusable project: ${providerErrorText(error)}`)
            controller.error(error)
          }
        },
        async cancel() { await text.return?.() },
      }), { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache, no-transform' } })
    } catch (error) {
      lastError = error
      if (req.signal.aborted) break
      console.warn(`[chat] ${attempt.model.providerId}/${attempt.model.id} failed: ${providerErrorText(error)}`)
      if (isAuthError(error)) break
    }
  }
  return handleAPIError(lastError, { hasOwnApiKey: ownKey })
}
