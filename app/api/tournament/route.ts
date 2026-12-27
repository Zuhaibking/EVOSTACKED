import { isAuthError, providerFailureMessage } from '@/lib/ai-provider'
import { artDirection } from '@/lib/art-direction'
import { candidateAttempts, type CandidateSlot } from '@/lib/candidate-models'
import { compareAll, DIVERSITY_DIMENSIONS, TOO_SIMILAR, type DiversityPair } from '@/lib/design-diversity'
import { createRateLimitResponse } from '@/lib/api-errors'
import { Duration } from '@/lib/duration'
import { formatFiles, formatSource } from '@/lib/format-source'
import { modelAttempts } from '@/lib/model-fallback'
import { addUsage, describeUsage, type ModelUsage } from '@/lib/model-usage'
import { getModelClient, LLMModel, LLMModelConfig, modelRejection, hasOwnApiKey, sanitizeModelParams } from '@/lib/models'
import { projectSpecSchema, type ProjectSpec } from '@/lib/platform/types'
import { getUserId } from '@/lib/server-auth'
import { toPrompt } from '@/lib/prompt'
import { recoverRun } from '@/lib/run-recovery'
import { loadRun, saveRun } from '@/lib/run-store'
import ratelimit, { OWN_KEY_LIMIT_MULTIPLIER, rateLimitKey } from '@/lib/ratelimit'
import { assertGeneratedFragment, fragmentCodeText, fragmentSchema as schema, fragmentSourceText, generatedFragmentSchema, type FragmentSchema } from '@/lib/schema'
import { Templates } from '@/lib/templates'
import {
  VARIANTS,
  VariantId,
  TournamentEvent,
  verdictSchema,
  DESIGN_CRITERIA,
  judgeAttempts,
  LOST_RUN,
  publicModel,
  type BattleModel,
  type DesignCriteria,
  type CandidateModel,
  type Verdict,
} from '@/lib/tournament'
import {
  ModelMessage,
  LanguageModel,
  generateObject,
  streamObject,
} from 'ai'

export const maxDuration = 300

const rateLimitMaxRequests = process.env.RATE_LIMIT_MAX_REQUESTS
  ? parseInt(process.env.RATE_LIMIT_MAX_REQUESTS)
  : 10
const ratelimitWindow = process.env.RATE_LIMIT_WINDOW
  ? (process.env.RATE_LIMIT_WINDOW as Duration)
  : '1d'

type RunArgs = {
  messages: ModelMessage[]
  template: Templates
  model: LLMModel
  config: LLMModelConfig
  seedCandidates?: Partial<Record<VariantId, FragmentSchema>>
  spec: ProjectSpec | null
  battle: boolean
}
type Subscriber = { send: (event: TournamentEvent) => void; close: () => void }
type TournamentJob = {
  key: string
  latest: Map<VariantId, TournamentEvent>
  verdict?: Extract<TournamentEvent, { type: 'verdict' }>
  done: boolean
  completedAt?: number
  abort: AbortController
  subscribers: Set<Subscriber>
}
// ponytail: generation itself runs in this one process. Finished designs are also written to disk
// (lib/run-store.ts), so they outlive it; running on several hosts needs a shared store.
const processState = globalThis as typeof globalThis & { __evoTournamentJobs?: Map<string, TournamentJob> }
const jobs = processState.__evoTournamentJobs ??= new Map<string, TournamentJob>()
const JOB_TTL = 60 * 60 * 1000
const JOB_LIMIT = 32
const ID = /^[A-Za-z0-9_-]{1,128}$/

function pruneJobs() {
  const expired = Date.now() - JOB_TTL
  for (const [key, job] of jobs) if (job.completedAt && job.completedAt <= expired) jobs.delete(key)
}

async function identity(projectID: unknown, runID: unknown) {
  const owner = await getUserId()
  if (!owner) return { response: Response.json({ error: 'Sign in to build or reopen a project.' }, { status: 401 }) }
  if (typeof projectID !== 'string' || !ID.test(projectID) || typeof runID !== 'string' || !ID.test(runID)) {
    return { response: Response.json({ error: 'Invalid project or generation ID.' }, { status: 400 }) }
  }
  return { key: JSON.stringify([owner, projectID, runID]), owner, projectID, runID }
}

export async function GET(req: Request) {
  const query = new URL(req.url).searchParams
  const access = await identity(query.get('projectID'), query.get('runID'))
  if (access.response) return access.response
  pruneJobs()
  const job = jobs.get(access.key!)
  if (job) return subscribe(job)
  try {
    const events = await savedEvents(access.key!, access.owner!, access.projectID!, access.runID!)
    if (events) return subscribe({ ...finishedJob(access.key!), latest: new Map(events.flatMap((event) => 'id' in event ? [[event.id, event]] : [])), verdict: events.find((event) => event.type === 'verdict') })
  } catch (error) {
    console.warn('[tournament] saved designs could not be looked up:', error instanceof Error ? error.name : 'error')
    return Response.json({ error: 'Your saved designs could not be reached right now. Check the connection, then reopen the project or retry.' }, { status: 503 })
  }
  return Response.json({ error: LOST_RUN }, { status: 404 })
}

const finishedJob = (key: string): TournamentJob => ({ key, latest: new Map(), done: true, abort: new AbortController(), subscribers: new Set() })

const restoring = new Map<string, Promise<TournamentEvent[] | null>>()

/** A run this process does not know: first from disk, then from its paused previews. Never from a model. */
function savedEvents(key: string, owner: string, projectID: string, runID: string): Promise<TournamentEvent[] | null> {
  const current = restoring.get(key)
  if (current) return current
  const next = (async () => {
    const saved = await loadRun(key)
    if (saved?.done) return saved.events
    const events = new Map<VariantId, TournamentEvent>()
    let unreadable: VariantId[] = []
    for (const event of saved?.events ?? []) if ('id' in event) events.set(event.id, event)
    if (VARIANTS.some((variant) => events.get(variant.id)?.type !== 'candidate_done')) {
      const recovered = await recoverRun(owner, projectID, runID)
      for (const [id, fragment] of Object.entries(recovered.found) as [VariantId, FragmentSchema][]) {
        if (events.get(id)?.type !== 'candidate_done') events.set(id, { type: 'candidate_done', id, fragment })
      }
      unreadable = recovered.unreadable.filter((id) => events.get(id)?.type !== 'candidate_done')
      for (const id of unreadable) events.set(id, { type: 'candidate_error', id, error: 'This design is saved, but could not be read right now. Reopen the project to try again.' })
    }
    if (![...events.values()].some((event) => event.type === 'candidate_done')) {
      if (unreadable.length) throw new Error('Saved previews did not answer')
      return null
    }
    for (const variant of VARIANTS) {
      if (!events.has(variant.id)) events.set(variant.id, { type: 'candidate_error', id: variant.id, error: 'This design was not finished before EvoStack stopped. Generate again to replace it.' })
    }
    const verdict = saved?.events.find((event) => event.type === 'verdict')
    const all = [...events.values(), ...(verdict ? [verdict] : [])]
    if (!unreadable.length) await saveRun(key, { done: true, events: all })
    console.log(`[tournament] restored ${[...events.values()].filter((event) => event.type === 'candidate_done').length} of ${VARIANTS.length} designs for ${projectID}`)
    return all
  })().finally(() => restoring.delete(key))
  restoring.set(key, next)
  return next
}

export async function DELETE(req: Request) {
  const query = new URL(req.url).searchParams
  const access = await identity(query.get('projectID'), query.get('runID'))
  if (access.response) return access.response
  pruneJobs()
  const job = jobs.get(access.key!)
  if (!job) return Response.json({ error: 'Generation not found.' }, { status: 404 })
  if (!job.done) {
    job.abort.abort()
    for (const variant of VARIANTS) {
      const latest = job.latest.get(variant.id)
      if (latest?.type !== 'candidate_done' && latest?.type !== 'candidate_error') {
        emit(job, { type: 'candidate_error', id: variant.id, error: 'Generation stopped.' })
      }
    }
    finish(job)
  }
  return Response.json({ stopped: true })
}

export async function POST(req: Request) {
  let body: Record<string, unknown>
  try { body = await req.json(); if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid body') }
  catch { return Response.json({ error: 'Invalid generation request.' }, { status: 400 }) }
  const access = await identity(body.projectID, body.runID)
  if (access.response) return access.response
  pruneJobs()
  const existing = jobs.get(access.key!)
  if (existing) return subscribe(existing)
  if (!Array.isArray(body.messages) || !body.model || typeof body.model !== 'object' || !body.config || typeof body.config !== 'object' || !body.template || typeof body.template !== 'object') {
    return Response.json({ error: 'Invalid generation input.' }, { status: 400 })
  }
  const args = body as unknown as RunArgs
  // A malformed spec degrades to a spec-less run instead of failing a paid build.
  const spec = body.spec == null ? null : projectSpecSchema.safeParse(body.spec)
  args.spec = spec && spec.success ? spec.data : null
  // Each direction has its own model slot. Only a user's own key replaces the lineup with their model.
  args.battle = body.battle === true || !hasOwnApiKey(body.config as LLMModelConfig)
  // Battle mode ignores the client model (server lineup); otherwise reject non-allowlisted models up front.
  if (!args.battle) {
    const rejected = modelRejection(body.model, body.config as LLMModelConfig)
    if (rejected) return rejected
  }
  if (body.seedCandidates !== undefined) {
    if (!body.seedCandidates || typeof body.seedCandidates !== 'object' || Array.isArray(body.seedCandidates)) return Response.json({ error: 'Invalid completed candidates.' }, { status: 400 })
    const seed: Partial<Record<VariantId, FragmentSchema>> = {}
    for (const [id, value] of Object.entries(body.seedCandidates)) {
      if (!VARIANTS.some(v => v.id === id)) return Response.json({ error: 'Invalid completed candidate ID.' }, { status: 400 })
      const parsed = schema.safeParse(value)
      if (!parsed.success || !fragmentCodeText(parsed.data.code).trim()) return Response.json({ error: 'Invalid completed candidate source.' }, { status: 400 })
      seed[id as VariantId] = parsed.data
    }
    args.seedCandidates = seed
  }
  // Always rate-limit (own keys get a roomier, separate bucket) and key by the signed-in user.
  const ownKey = !args.battle && hasOwnApiKey(args.config)
  const limit = await ratelimit(
    rateLimitKey(req, await getUserId(), ownKey),
    ownKey ? rateLimitMaxRequests * OWN_KEY_LIMIT_MULTIPLIER : rateLimitMaxRequests,
    ratelimitWindow,
  )
  // Another request may have registered this run during the rate-limit await.
  const raced = jobs.get(access.key!)
  if (raced) return subscribe(raced)
  if (limit) return createRateLimitResponse(limit)
  if (jobs.size >= JOB_LIMIT) {
    const oldestDone = [...jobs].filter(([, job]) => job.done).sort((a, b) => (a[1].completedAt || 0) - (b[1].completedAt || 0))[0]
    if (oldestDone) jobs.delete(oldestDone[0])
    else return Response.json({ error: 'Too many builds are running. Wait for a build to finish or stop one.' }, { status: 429 })
  }
  const job: TournamentJob = { key: access.key!, latest: new Map(), done: false, abort: new AbortController(), subscribers: new Set() }
  jobs.set(access.key!, job)
  void runJob(job, args)
  return subscribe(job)
}

function emit(job: TournamentJob, event: TournamentEvent) {
  if (job.done) return
  if ('id' in event) job.latest.set(event.id, event)
  if (event.type === 'verdict') job.verdict = event
  if (event.type === 'candidate_done' || event.type === 'candidate_error' || event.type === 'verdict') persist(job, false)
  for (const subscriber of job.subscribers) subscriber.send(event)
}

function persist(job: TournamentJob, done: boolean) {
  const settled = [...job.latest.values()].filter((event) => event.type === 'candidate_done' || event.type === 'candidate_error')
  void saveRun(job.key, { done, events: job.verdict ? [...settled, job.verdict] : settled })
}

function finish(job: TournamentJob) {
  if (job.done) return
  emit(job, { type: 'tournament_done' })
  persist(job, true)
  job.done = true
  job.completedAt = Date.now()
  for (const subscriber of [...job.subscribers]) subscriber.close()
  job.subscribers.clear()
}

function subscribe(job: TournamentJob) {
  const encoder = new TextEncoder()
  let subscriber: Subscriber
  const stream = new ReadableStream({
    start(controller) {
      subscriber = {
        send(event) {
          try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)) }
          catch { job.subscribers.delete(subscriber) }
        },
        close() { job.subscribers.delete(subscriber); try { controller.close() } catch { /* Detached browser. */ } },
      }
      for (const variant of VARIANTS) {
        const latest = job.latest.get(variant.id)
        if (latest) subscriber.send(latest)
      }
      if (job.verdict) subscriber.send(job.verdict)
      if (job.done) { subscriber.send({ type: 'tournament_done' }); subscriber.close() }
      else job.subscribers.add(subscriber)
    },
    cancel() { job.subscribers.delete(subscriber) },
  })
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' } })
}

/** Last thing the model reads. Stated only earlier, it got lost and Vivid came back as one giant page. */
const PROJECT_STRUCTURE = 'Project structure (required, or the answer is rejected): for a web project, code holds only a short entry page that imports and composes the sections. Every section is its own complete component file in files under components/ (for example components/Hero.tsx), and content lives in a data/ file. Never write the sections inside the entry page. Working software matters as much as the look: complete every requested function, including its empty, error and success states, before adding decoration. This rule does not apply to Python apps.'

async function formatted(fragment: FragmentSchema): Promise<FragmentSchema> {
  const files = await formatFiles(fragment.files ?? [])
  return { ...fragment, code: await formatSource(fragment.file_path, fragment.code), files }
}

const labelOf = (id: VariantId) => VARIANTS.find((v) => v.id === id)?.label ?? id

const DIMENSION_FIX: Record<(typeof DIVERSITY_DIMENSIONS)[number], string> = {
  typography: 'the same fonts', color: 'the same color families', layout: 'the same layout and shape vocabulary',
  hero: 'the same hero composition', sections: 'the same sections in the same order', copy: 'similar headlines',
}

/** Tells the studio what it has in common with the other one, without showing the other design. */
function duplicateReason(pair: DiversityPair<VariantId>): string {
  const shared = DIVERSITY_DIMENSIONS.filter((key) => pair.dimensions[key] >= 0.6).map((key) => DIMENSION_FIX[key])
  return `another studio delivered almost the same design: ${shared.join(', ') || 'the same overall composition'}. Start again from a different skeleton of your own design system, with another section order, hero and way of showing the offer. Keep all required content and functions.`
}

/** Measured duplication costs polish. In a matching pair, the design that strayed further from its own direction pays. */
function penaltyFor(id: VariantId, pairs: DiversityPair<VariantId>[], scores: { id: VariantId; adherence: number }[]): number {
  const adherence = (other: VariantId) => scores.find((s) => s.id === other)?.adherence ?? 0
  const worst = Math.max(0, ...pairs.filter((pair) => pair.tooSimilar && (pair.a === id || pair.b === id))
    .filter((pair) => adherence(id) <= adherence(pair.a === id ? pair.b : pair.a))
    .map((pair) => pair.overall))
  return worst ? Math.round(Math.min(0.4, 0.1 + (worst - TOO_SIMILAR)) * 100) / 100 : 0
}

function describeDiversity(pairs: DiversityPair<VariantId>[]): string {
  const closest = [...pairs].sort((a, b) => b.overall - a.overall)[0]
  if (!closest) return ''
  const percent = Math.round(closest.overall * 100)
  return closest.tooSimilar
    ? `Measured from the code: ${labelOf(closest.a)} and ${labelOf(closest.b)} are too alike (${percent}% similar).`
    : `Measured from the code: the closest two designs, ${labelOf(closest.a)} and ${labelOf(closest.b)}, are ${percent}% similar.`
}

type Outcome = { id: VariantId; fragment: FragmentSchema | null; error: string | null; model: CandidateModel | null }

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e ?? 'unknown error')).slice(0, 600)

function briefText(messages: ModelMessage[], spec: ProjectSpec | null) {
  const chat = messages
    .map((m) => typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content)
        ? m.content.map((c: any) => c.type === 'text' ? c.text : c.type === 'image' ? '[image]' : '').join('\n')
        : '')
    .join('\n')
    .slice(0, 2000)
  if (!spec) return chat
  const must = spec.features.filter((f) => f.priority === 'must').map((f) => f.name).slice(0, 10).join(', ')
  return `${chat}\n\nSPEC: ${spec.name} (${spec.projectType}) — ${spec.summary.slice(0, 400)}${must ? `\nMust-have features: ${must}` : ''}`
}

async function runJob(job: TournamentJob, args: RunArgs) {
  const send = (event: TournamentEvent) => emit(job, event)
  const { messages, template, model, config, spec, battle } = args
  const startedAt = Date.now()
  const deadline = setTimeout(() => {
    job.abort.abort()
    for (const variant of VARIANTS) {
      const latest = job.latest.get(variant.id)
      if (latest?.type !== 'candidate_done' && latest?.type !== 'candidate_error') {
        send({ type: 'candidate_error', id: variant.id, error: 'Generation timed out. Start a new run to continue building.' })
      }
    }
    finish(job)
  }, maxDuration * 1000)
  deadline.unref?.()
  try {
    // Battle runs on server-chosen models with server keys only; never forward client sampling/keys there.
    const modelParams = sanitizeModelParams(config) // never spread raw client config into SDK calls
    const userModel: BattleModel = { id: model.id, name: model.name, provider: model.provider, providerId: model.providerId }
    const baseSystem = toPrompt(template, spec)
    // Finished candidates so far: a new one is compared with them before it is accepted.
    const finished = new Map<VariantId, FragmentSchema>()
    const competitorIds = new Set<string>()

    const tasks = VARIANTS.map(async (variant): Promise<Outcome> => {
      const seed = args.seedCandidates?.[variant.id]
      if (seed) {
        finished.set(variant.id, seed)
        send({ type: 'candidate_done', id: variant.id, fragment: seed })
        return { id: variant.id, fragment: seed, error: null, model: null }
      }
      // Battle: the server lineup. Otherwise the user's model first, then the same provider's backup.
      const chosen = battle ? [] : modelAttempts(userModel, config)
      const attempts: (BattleModel & Pick<CandidateSlot, 'effort'>)[] = (battle ? candidateAttempts(variant.id) : chosen.map((attempt) => attempt.model))
        .map((slot) => ({ ...slot, temperature: variant.temperature }))
      let lastError = 'unknown error'
      let lastModel: CandidateModel | null = null
      let note: string | undefined
      let retried = false
      let redesigned = false
      // A valid design that was sent back for being too similar; still better than no design.
      let spare: { fragment: FragmentSchema; model: CandidateModel } | null = null
      let rejection = ''
      let usage: ModelUsage | null = null
      for (let i = 0; i < attempts.length; i++) {
        const slot = attempts[i]
        const shown = publicModel(slot)
        lastModel = shown
        competitorIds.add(slot.id)
        send({
          type: 'candidate_start',
          id: variant.id,
          label: variant.label,
          sigil: variant.sigil,
          model: shown,
          ...(note ? { note } : {}),
        })
        try {
          const client = battle ? getModelClient(slot, {}) : getModelClient(chosen[i].model, chosen[i].config)
          const result = streamObject({
            model: client as LanguageModel,
            schema: generatedFragmentSchema,
            system: `${baseSystem}\n\n${artDirection(variant.id)}\n\n${PROJECT_STRUCTURE}${rejection ? `\n\nYour previous answer was rejected: ${rejection}\nReturn the complete project again with that fixed.` : ''}`,
            messages,
            maxRetries: battle ? 3 : 0, // spaced 2, 4, 8 s: "overloaded" answers usually clear in seconds
            ...(battle ? {} : modelParams),
            temperature: slot.temperature ?? variant.temperature, // reasoning models ignore it (lib/models.ts)
            ...(slot.effort && slot.providerId === 'openai' ? { providerOptions: { openai: { reasoningEffort: slot.effort } } } : {}),
            abortSignal: job.abort.signal,
          })
          let last: any = undefined
          for await (const partial of result.partialObjectStream) {
            last = partial
            send({ type: 'candidate_chunk', id: variant.id, fragment: partial, model: shown })
          }
          usage = addUsage(usage, slot.id, await Promise.resolve(result.usage).catch(() => null))
          const output = (await result.object) ?? last
          let final: FragmentSchema
          try { final = await formatted(assertGeneratedFragment(output)) } catch (invalid) {
            console.warn(`[tournament] ${variant.id} rejected output files: ${[output?.file_path, ...(output?.files ?? []).map((f: any) => f?.file_path)].join(', ').slice(0, 400)}`)
            throw invalid
          }
          const served: CandidateModel = { ...shown, servedId: (await Promise.resolve(result.response).catch(() => null))?.modelId, usage }
          console.log(`[tournament] ${variant.id} designed by ${slot.providerId}/${slot.id} (served: ${served.servedId ?? 'not reported'})${i > 0 ? ` — FALLBACK, ${attempts[0].id} was configured` : ''}; ${describeUsage(usage)}`)
          // Two designs that measure as the same page: send this one back once, with the reasons.
          const twin = compareAll([...finished].map(([id, fragment]) => ({ id, fragment })).concat({ id: variant.id, fragment: final }))
            .filter((pair) => pair.b === variant.id && pair.tooSimilar)
            .sort((a, b) => b.overall - a.overall)[0]
          if (twin) console.warn(`[diversity] ${variant.id} vs ${twin.a}: ${twin.overall} (limit ${TOO_SIMILAR}) ${JSON.stringify(twin.dimensions)}${redesigned ? ' — kept after one redesign' : ''}`)
          if (twin && !redesigned && Date.now() - startedAt < (maxDuration - 150) * 1000) {
            redesigned = true
            spare = { fragment: final, model: served }
            rejection = duplicateReason(twin)
            note = `Too close to ${labelOf(twin.a)} — designing it again.`
            i--
            continue
          }
          finished.set(variant.id, final)
          send({ type: 'candidate_done', id: variant.id, fragment: final, model: served })
          return { id: variant.id, fragment: final, error: null, model: served }
        } catch (e) {
          lastError = (hasOwnApiKey(config) && !battle ? null : providerFailureMessage(e, slot.name, slot.providerId)) ?? errorText(e)
          console.warn(`[tournament] ${variant.id} on ${slot.providerId}/${slot.id} failed: ${lastError.slice(0, 200)}`)
          // A rejected key fails for every model of that provider: skip them, report it when none is left.
          if (isAuthError(e)) while (attempts[i + 1]?.providerId === slot.providerId) attempts.splice(i + 1, 1)
          // Fall back only while there is room for a full second generation.
          if (job.abort.signal.aborted || Date.now() - startedAt > (maxDuration - 120) * 1000) break
          // The model answered but the project was malformed: ask it once more before changing models.
          if (battle && !retried && !providerFailureMessage(e, slot.name)) {
            retried = true
            rejection = lastError
            note = `${slot.name} returned an incomplete project — trying again.`
            i--
          } else if (attempts[i + 1]) note = `${slot.name} failed — switched to ${attempts[i + 1].name}.`
        }
      }
      if (spare && !job.abort.signal.aborted) {
        console.warn(`[diversity] ${variant.id} redesign failed (${lastError.slice(0, 120)}) — keeping its first design`)
        finished.set(variant.id, spare.fragment)
        send({ type: 'candidate_done', id: variant.id, ...spare })
        return { id: variant.id, fragment: spare.fragment, error: null, model: spare.model }
      }
      send({ type: 'candidate_error', id: variant.id, error: lastError, ...(lastModel ? { model: lastModel } : {}) })
      return { id: variant.id, fragment: null, error: lastError, model: lastModel }
    })

    const results = await Promise.all(tasks)
    if (job.abort.signal.aborted) return
    const successful = results.filter((r) => r.fragment && !r.error)
    if (successful.length === 0) return
    const byModel = new Map<string, string[]>()
    for (const r of successful) if (r.model) byModel.set(r.model.id, [...(byModel.get(r.model.id) ?? []), r.id])
    console.log(`[tournament] models used: ${[...byModel].map(([id, who]) => `${id} → ${who.join(' + ')}`).join('; ') || 'saved candidates'}`)

    send({ type: 'verdict', verdict: await judge(job, successful, briefText(messages, spec), competitorIds) })
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 1000) : 'Generation failed.'
    for (const variant of VARIANTS) if (job.latest.get(variant.id)?.type !== 'candidate_done') send({ type: 'candidate_error', id: variant.id, error: message })
  } finally {
    clearTimeout(deadline)
    finish(job)
  }
}

/** Neutral judge (not a competitor when possible) → the provider's other model → provisional verdict with null scores. Never fabricates numbers. */
async function judge(job: TournamentJob, successful: Outcome[], brief: string, competitorIds: Set<string>): Promise<Verdict> {
  const prompt = `You are the chief editor of a tournament that judges competing implementations of a user brief. Each candidate was assigned a different design direction; judge it against ITS OWN direction, not against the others' taste. Score 0–1 on every criterion of the schema, using the source as evidence: clarity (is the code coherent and likely to run), completeness (required content and real working forms), adherence to the assigned direction, and the design criteria. Use the whole range and do not give a direction an advantage because of its style. Conventional, template-like pages score low on identity and layout even when they are tidy. Compare the candidates with each other: a candidate that repeats another's composition loses points on layout, composition and components; sharing required functions or content is not repetition. Pick exactly one winner among the listed candidates. Be terse and editorial.

ASSIGNED DIRECTIONS
- MINIMAL (Minimalist): few quiet sections, one sans family, neutral ground with one accent, hairlines, exact and useful.
- RICH (Editorial): magazine spreads on changing asymmetric grids, display serif, rules, captions, pull quotes, deep inks, narrative.
- PLAYFUL (Vivid): clashing saturated color fields, very heavy sans, unequal and rotated shapes, interactive and loud.

USER BRIEF:
${brief}

CANDIDATES:
${successful.map((r) => {
  const f: any = r.fragment ?? {}
  return `--- ${r.id.toUpperCase()} (${VARIANTS.find((v) => v.id === r.id)?.label}) ---
title: ${f.title ?? ''}
description: ${f.description ?? ''}
file: ${f.file_path ?? ''}
code:
${fragmentSourceText(f).slice(0, 60_000)}`
}).join('\n\n')}`

  const diversity = compareAll(successful.map((r) => ({ id: r.id, fragment: r.fragment! })))
  const measured = diversity.length ? `\n\nMEASURED SIMILARITY OF THE SOURCES (0 = nothing in common, 1 = same design; ${TOO_SIMILAR} and above counts as duplication)\n${diversity.map((pair) => `${pair.a} / ${pair.b}: ${pair.overall} (${DIVERSITY_DIMENSIONS.map((key) => `${key} ${pair.dimensions[key]}`).join(', ')})`).join('\n')}` : ''
  const diversityNote = describeDiversity(diversity)

  // Neutral seat first, then the provider's other model.
  const attempts = judgeAttempts(competitorIds)
  const ids = new Set(successful.map((r) => r.id))
  const clamp = (n: unknown) => typeof n === 'number' && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0
  for (const seat of attempts) {
    if (job.abort.signal.aborted) break
    try {
      const { object, usage } = await generateObject({
        model: getModelClient(seat, {}) as LanguageModel,
        schema: verdictSchema,
        prompt: prompt + measured,
        maxRetries: 0,
        temperature: 0.2,
        abortSignal: AbortSignal.any([job.abort.signal, AbortSignal.timeout(90_000)]),
      })
      console.log(`[tournament] judged by ${seat.id}; ${describeUsage(addUsage(null, seat.id, usage))}`)
      const seen = new Set<string>()
      const scores = object.scores
        .filter((s) => {
          if (!ids.has(s.id) || seen.has(s.id)) return false
          seen.add(s.id)
          return true
        })
        .map((s) => {
          const criteria = Object.fromEntries((['completeness', 'adherence', ...DESIGN_CRITERIA] as const).map((key) => [key, clamp(s[key])])) as DesignCriteria
          const duplicationPenalty = penaltyFor(s.id, diversity, object.scores)
          const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length
          const round = (n: number) => Math.round(n * 1000) / 1000
          const clarity = clamp(s.clarity)
          const fit = round(mean([criteria.completeness, criteria.adherence]))
          const polish = round(Math.max(0, mean(DESIGN_CRITERIA.map((key) => criteria[key])) - duplicationPenalty))
          return {
            id: s.id, clarity, fit, polish, composite: round((clarity + fit + polish) / 3), criteria,
            ...(duplicationPenalty ? { duplicationPenalty } : {}),
            comment: duplicationPenalty ? `${s.comment} Loses ${duplicationPenalty} polish for repeating another candidate.` : s.comment,
          }
        })
      if (scores.length) console.log(`[judge] ${seat.id}: ${scores.map((s) => `${s.id} ${s.composite} (adherence ${s.criteria.adherence}, layout ${s.criteria.layout})`).join('; ')} | ${diversityNote}`)
      if (!scores.length) throw new Error('Judge returned no scores for the finished candidates.')
      // Winner = highest recomputed composite; the judge's own pick breaks ties.
      const best = scores.reduce((a, b) => (b.composite > a.composite || (b.composite === a.composite && b.id === object.winnerId) ? b : a))
      return { winnerId: best.id, reasoning: object.reasoning, scores, provisional: false, judge: publicModel(seat), diversity, diversityNote }
    } catch (e) {
      console.warn(`[tournament] judge ${seat.id} failed: ${errorText(e).slice(0, 200)}`)
      if (isAuthError(e)) break
    }
  }
  return {
    winnerId: null,
    reasoning: 'Judge unavailable — no scores were invented. The winner will be decided by measured preview evidence.',
    scores: successful.map((r) => ({ id: r.id, clarity: null, fit: null, polish: null, composite: null, comment: 'Not judged — judge unavailable.' })),
    provisional: true,
    judge: null,
    diversity,
    diversityNote,
  }
}
