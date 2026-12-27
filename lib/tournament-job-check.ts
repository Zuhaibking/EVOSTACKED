import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import type { FragmentSchema } from './schema'

async function check() {
  const dataDir = mkdtempSync(join(tmpdir(), 'evo-runs-'))
  process.env.EVOSTACK_PLATFORM_DIR = dataDir
  type Variant = 'minimal' | 'rich' | 'playful'
  const fragment = (id: Variant): FragmentSchema => ({
    commentary: '', template: 'nextjs-developer', title: id, description: '',
    additional_dependencies: [], has_additional_dependencies: false, install_dependencies_command: '', port: 3000,
    file_path: 'pages/index.tsx', code: `import Hero from '../components/Hero'; export default function Page(){return <Hero/>}`,
    files: [
      { file_path: 'components/Hero.tsx', file_content: `import { title } from '../data/site'; export default function Hero(){return <main>{title}</main>}` },
      { file_path: 'data/site.ts', file_content: `export const title = '${id}'` },
    ],
  })
  const streams: { id: Variant; signal: AbortSignal; release: () => void }[] = []
  const fixture = {
    userId: 'owner-fixture' as string | null,
    rateCalls: 0,
    judges: 0,
    /** What the preview sandboxes still hold; 'offline' when the service does not answer. */
    previews: {} as Partial<Record<Variant, FragmentSchema>> | 'offline',
    unreadable: [] as Variant[],
    recoveries: 0,
    async recover() {
      fixture.recoveries++
      if (fixture.previews === 'offline') throw new TypeError('fetch failed')
      return { found: fixture.previews, unreadable: fixture.unreadable }
    },
    /** Overrides what a direction delivers; gets the system prompt, so it can react to a rejection. */
    design: null as null | ((id: Variant, system: string) => FragmentSchema),
    stream(args: { system: string; abortSignal: AbortSignal }) {
      const id: Variant = args.system.includes('STUDIO B') ? 'rich' : args.system.includes('STUDIO C') ? 'playful' : 'minimal'
      let release!: () => void
      const ready = new Promise<void>(resolve => { release = resolve })
      const entry = { id, signal: args.abortSignal, release }
      streams.push(entry)
      args.abortSignal.addEventListener('abort', release, { once: true })
      const made = fixture.design?.(id, args.system) ?? fragment(id)
      return {
        partialObjectStream: (async function* () {
          await ready
          if (args.abortSignal.aborted) throw new Error('Generation stopped')
          yield { title: id, code: '' }
          yield made
        })(),
        object: ready.then(() => made),
      }
    },
    async judge() {
      fixture.judges++
      return { object: { winnerId: 'minimal', reasoning: 'Fixture judgment', scores: ['minimal', 'rich', 'playful'].map(id => ({ id, clarity: .9, completeness: .9, adherence: id === 'minimal' ? .9 : .7, identity: .9, layout: .9, typography: .9, color: .9, composition: .9, components: .9, hierarchy: .9, quality: .9, comment: 'Fixture' })) } }
    },
  }
  type Job = { done: boolean; completedAt?: number; abort: AbortController; subscribers: Set<unknown>; latest: Map<string, unknown> }
  const globals = globalThis as typeof globalThis & { __evoTournamentFixture?: typeof fixture; __evoTournamentJobs?: Map<string, Job> }
  globals.__evoTournamentFixture = fixture
  globals.__evoTournamentJobs = new Map()
  const bundle = await build({
    entryPoints: ['app/api/tournament/route.ts'], absWorkingDir: process.cwd(), platform: 'node', format: 'cjs', bundle: true, packages: 'external', write: false,
    plugins: [{ name: 'job-fixtures', setup(b) {
      const mocks: Record<string, string> = {
        '@clerk/nextjs/server': `export async function auth(){return {userId:globalThis.__evoTournamentFixture.userId}}`,
        '@/lib/models': `export function getModelClient(){return 'fixture-model'};export function modelRejection(){return null};export function hasOwnApiKey(c){return Boolean(c&&typeof c.apiKey==='string'&&c.apiKey.trim())};export function sanitizeModelParams(){return {}}`,
        '@/lib/run-recovery': `export async function recoverRun(){return globalThis.__evoTournamentFixture.recover()}`,
        '@/lib/prompt': `export function toPrompt(){return 'Fixture template'}`,
        '@/lib/ratelimit': `export default async function ratelimit(){globalThis.__evoTournamentFixture.rateCalls++;return false};export const OWN_KEY_LIMIT_MULTIPLIER=10;export function rateLimitKey(){return 'fixture'}`,
        // streamObject is synchronous in ai v7 (the route no longer awaits it); generateObject stays async.
        ai: `export function streamObject(args){return globalThis.__evoTournamentFixture.stream(args)};export async function generateObject(){return globalThis.__evoTournamentFixture.judge()}`,
      }
      b.onResolve({ filter: /^(@clerk\/nextjs\/server|@\/lib\/(models|prompt|run-recovery|ratelimit)|ai)$/ }, args => ({ path: args.path, namespace: 'fixture' }))
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: mocks[args.path], loader: 'js' }))
    } }],
  })
  const fixtureModule = { exports: {} as Record<'POST' | 'GET' | 'DELETE', (req: Request) => Promise<Response>> }
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(resolve('lib/tournament-job-check.ts')), fixtureModule, fixtureModule.exports)
  const api = fixtureModule.exports
  const body = { projectID: 'project-fixture', runID: 'run-fixture', messages: [{ role: 'user', content: 'Personal portfolio' }], template: {}, model: { id: 'fixture' }, config: { model: 'fixture' } }
  const post = (extra: Record<string, unknown> = {}) => api.POST(new Request('http://fixture.invalid/api/tournament', { method: 'POST', body: JSON.stringify({ ...body, ...extra }) }))
  const action = (method: 'GET' | 'DELETE', runID = body.runID) => api[method](new Request(`http://fixture.invalid/api/tournament?projectID=${body.projectID}&runID=${runID}`, { method }))
  const events = (text: string) => text.trim().split('\n\n').filter(Boolean).map(line => JSON.parse(line.replace(/^data: /, '')))
  const settle = async () => { for (const stream of streams) stream.release(); await new Promise(resolve => setTimeout(resolve, 0)) }
  const originalTimer = globalThis.setTimeout
  const deadlines: (() => void)[] = []
  globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    if (delay === 300_000) deadlines.push(() => callback(...args))
    return originalTimer(callback, delay, ...args)
  }) as typeof globalThis.setTimeout
  try {
    fixture.userId = null
    assert.equal((await post()).status, 401)
    fixture.userId = 'owner-fixture'
    assert.equal((await post({ runID: '../bad' })).status, 400)
    assert.equal((await action('GET', 'missing-run')).status, 404)
    assert.equal(streams.length, 0)

    const first = await post()
    assert.equal(first.status, 200)
    assert.equal(streams.length, 3)
    assert.equal(fixture.rateCalls, 1)
    const reader = first.body!.getReader()
    const firstEvent = await reader.read()
    assert.match(new TextDecoder().decode(firstEvent.value), /candidate_start/)
    await reader.cancel()
    assert.ok(streams.every(s => !s.signal.aborted), 'Browser detach must not cancel the paid generation')
    const duplicate = await post({ messages: undefined, config: undefined })
    assert.equal(duplicate.status, 200, 'Existing job replay precedes new input/rate/model work')
    await duplicate.body!.cancel()
    assert.equal(streams.length, 3)
    assert.equal(fixture.rateCalls, 1)
    fixture.userId = 'another-owner'
    assert.equal((await action('GET')).status, 404)
    assert.equal((await action('DELETE')).status, 404)
    fixture.userId = 'owner-fixture'
    const resumed = await action('GET')
    const resumedText = resumed.text()
    await settle()
    const completed = events(await resumedText)
    assert.equal(completed.filter(e => e.type === 'candidate_done').length, 3)
    assert.ok(completed.some(e => e.type === 'verdict'))
    assert.equal(completed.at(-1).type, 'tournament_done')
    assert.equal(streams.length, 3, 'Resume must use the original three model calls')
    assert.equal(fixture.judges, 1)
    const replay = events(await (await action('GET')).text())
    assert.equal(replay.length, 5, 'Completed replay retains only final candidates, verdict, and terminal event')
    assert.equal(replay.filter(e => e.type === 'candidate_chunk').length, 0)

    const stopped = await post({ runID: 'stop-fixture' })
    await stopped.body!.cancel()
    assert.equal(streams.length, 6)
    assert.equal((await action('DELETE', 'stop-fixture')).status, 200)
    assert.ok(streams.slice(3).every(s => s.signal.aborted), 'Only explicit DELETE aborts model work')
    const canceled = events(await (await action('GET', 'stop-fixture')).text())
    assert.equal(canceled.filter(e => e.type === 'candidate_error').length, 3)
    assert.equal(canceled.at(-1).type, 'tournament_done')

    assert.equal((await post({ runID: 'seed-fixture', seedCandidates: { minimal: { ...fragment('minimal'), code: {} } } })).status, 400)
    const seeded = await post({ runID: 'seed-fixture', seedCandidates: { minimal: fragment('minimal') } })
    const seededText = seeded.text()
    assert.equal(streams.length, 8, 'A completed seed avoids generating that variant again')
    await settle()
    const seededEvents = events(await seededText)
    assert.equal(seededEvents.filter(e => e.type === 'candidate_done').length, 3)
    assert.ok(seededEvents.some(e => e.type === 'verdict'))
    assert.equal(fixture.judges, 2)
    const allSeeded = await post({ runID: 'all-seed-fixture', seedCandidates: Object.fromEntries(['minimal', 'rich', 'playful'].map(id => [id, fragment(id as Variant)])) })
    assert.equal(events(await allSeeded.text()).filter(e => e.type === 'candidate_done').length, 3)
    assert.equal(streams.length, 8)

    const timedOut = await post({ runID: 'timeout-fixture' })
    const timeoutText = timedOut.text()
    assert.equal(streams.length, 11)
    deadlines.at(-1)!()
    const timedOutEvents = events(await timeoutText)
    assert.equal(timedOutEvents.filter(e => e.type === 'candidate_error' && /timed out/.test(e.error)).length, 3)
    assert.equal(timedOutEvents.at(-1).type, 'tournament_done')
    assert.ok(streams.slice(8).every(s => s.signal.aborted), 'The bounded server deadline aborts hung model requests')

    // Two studios deliver the same page: the later one is sent back once, and pays if it insists.
    const page = (font: string, color: string, hero: string, sections: string) => ({ ...fragment('minimal'), files: [{ file_path: 'components/Mark.tsx', file_content: `import { title } from '../data/site'; export default function Mark(){return <b>{title}</b>}` }, { file_path: 'data/site.ts', file_content: `export const title = 'Fixture'` }], code: `import Mark from '../components/Mark'; export default function Page(){return <main className="font-['${font}'] ${color}"><section className="${hero}"><h1>${font}</h1></section>${sections}<Mark/></main>}` })
    const calm = page('Inter Tight', 'bg-white text-[#111111]', 'mx-auto max-w-3xl py-32 text-left', '<section id="menu" className="grid grid-cols-3 gap-8 border-t"><h2>Menu</h2></section><section id="contact" className="border-t py-24"><h2>Contact</h2></section>')
    const loud = page('Archivo Black', 'bg-[#ff3b1f] text-black', 'relative flex min-h-screen items-end rotate-2 rounded-full border-4', '<section id="playground" className="flex snap-x overflow-x-auto shadow-[8px_8px_0_#000]"><h2>Mix it</h2></section><section id="reviews" className="bg-[#5b2eff] -rotate-1"><h2>Shout</h2></section>')
    const print = page('Playfair Display', 'bg-[#f3ead8] text-[#5a1220]', 'grid grid-cols-12 gap-6', '<section id="story" className="columns-2 border-y-2"><h2>An essay</h2></section><section id="gallery" className="grid grid-cols-12 bg-[#1d2b4f]"><h2>Plates</h2></section>')
    const runDesigns = async (runID: string, stubborn: boolean, breaks = false) => {
      const before = streams.length
      fixture.design = (id, system) => id === 'playful' ? loud : id === 'minimal' ? calm : !stubborn && /another studio delivered|was rejected/.test(system) ? (breaks ? { ...print, code: '' } : print) : calm
      const response = (await post({ runID })).text()
      streams.slice(before).filter(s => s.id !== 'rich').forEach(s => s.release())
      await new Promise(resolve => originalTimer(resolve, 20))
      for (let i = 0; i < 5; i++) { for (const s of streams) s.release(); await new Promise(resolve => originalTimer(resolve, 10)) }
      return { calls: streams.length - before, result: events(await response) }
    }
    const fixed = await runDesigns('twin-fixed', false)
    assert.equal(fixed.calls, 4, 'Only the duplicate is designed again, once')
    assert.match(fixed.result.find(e => e.type === 'candidate_done' && e.id === 'rich').fragment.code, /Playfair/)
    const fixedVerdict = fixed.result.find(e => e.type === 'verdict').verdict
    assert.ok(fixedVerdict.diversity.length === 3 && fixedVerdict.diversity.every((pair: { tooSimilar: boolean }) => !pair.tooSimilar))
    const kept = await runDesigns('twin-kept', true)
    assert.equal(kept.calls, 4, 'A second duplicate is kept rather than looping')
    const verdict = kept.result.find(e => e.type === 'verdict').verdict
    const scoreOf = (id: Variant) => verdict.scores.find((s: { id: Variant }) => s.id === id)
    assert.ok(scoreOf('rich').duplicationPenalty > 0 && scoreOf('rich').polish < scoreOf('minimal').polish, 'The copy that strayed from its direction pays')
    assert.equal(scoreOf('playful').duplicationPenalty, undefined)
    assert.match(verdict.diversityNote, /too alike/)
    const broken = await runDesigns('twin-broken', false, true)
    assert.match(broken.result.find(e => e.type === 'candidate_done' && e.id === 'rich').fragment.code, /Inter Tight/, 'A failed redesign keeps the first valid design')
    assert.equal(broken.result.filter(e => e.type === 'candidate_error').length, 0)
    fixture.design = null
    const callsSoFar = streams.length

    const registry = globals.__evoTournamentJobs!
    const completedJob = registry.get(JSON.stringify(['owner-fixture', body.projectID, body.runID]))!
    completedJob.completedAt = Date.now() - 3_600_001
    const expired = await action('GET')
    assert.equal(registry.has(JSON.stringify(['owner-fixture', body.projectID, body.runID])), false, 'Completed entries expire after the bounded TTL')
    assert.deepEqual(events(await expired.text()), replay, 'An expired run comes back from disk exactly as it finished')

    // The server restarts: nothing is left in memory.
    const parked = [...registry]
    registry.clear()
    const judgesSoFar = fixture.judges, recoveriesSoFar = fixture.recoveries
    assert.deepEqual(events(await (await action('GET')).text()), replay)
    fixture.userId = 'another-owner'
    assert.equal((await action('GET')).status, 404, 'A saved run stays private to its owner')
    fixture.userId = 'owner-fixture'
    // One preview does not answer: the others open now, and the next visit looks again.
    fixture.previews = { minimal: fragment('minimal') }
    fixture.unreadable = ['rich', 'playful']
    const partly = events(await (await action('GET', 'only-in-previews')).text())
    assert.equal(partly.filter((e) => e.type === 'candidate_error' && /could not be read right now/.test(e.error)).length, 2)
    fixture.unreadable = []
    fixture.previews = { minimal: fragment('minimal'), rich: fragment('rich') }
    const pair = await Promise.all([action('GET', 'only-in-previews'), action('GET', 'only-in-previews')])
    const restored = events(await pair[0].text())
    assert.deepEqual(events(await pair[1].text()), restored)
    assert.deepEqual(restored.map((e) => [e.type, e.id]), [['candidate_done', 'minimal'], ['candidate_done', 'rich'], ['candidate_error', 'playful'], ['tournament_done', undefined]])
    assert.equal(fixture.recoveries, recoveriesSoFar + 3, 'Two tabs share one recovery')
    await (await action('GET', 'only-in-previews')).text()
    assert.equal(fixture.recoveries, recoveriesSoFar + 3, 'A recovered run is saved')
    fixture.previews = 'offline'
    assert.equal((await action('GET', 'cannot-look')).status, 503, 'Not being able to look is not the same as lost')
    fixture.previews = {}
    assert.equal((await action('GET', 'cannot-look')).status, 404)
    // Stopped halfway: the design that finished survives, the others say so, and no model is called.
    const half = await post({ runID: 'half-done' })
    await half.body!.cancel()
    streams.at(-3)!.release()
    await new Promise(resolve => originalTimer(resolve, 40))
    registry.get(JSON.stringify(['owner-fixture', body.projectID, 'half-done']))!.abort.abort()
    registry.clear()
    const finishedOne = events(await (await action('GET', 'half-done')).text())
    assert.equal(finishedOne.filter((e) => e.type === 'candidate_done').length, 1)
    assert.equal(finishedOne.filter((e) => e.type === 'candidate_error').length, 2)
    assert.equal(streams.length, callsSoFar + 3, 'Restoring never calls a model')
    assert.equal(fixture.judges, judgesSoFar)
    assert.ok(readdirSync(join(dataDir, 'runs')).every((name) => /^[0-9a-f]{64}\.json(\.tmp)?$/.test(name)))
    for (const [key, job] of parked) registry.set(key, job)
    const sample = [...registry.values()][0]
    registry.clear()
    for (let i = 0; i < 32; i++) registry.set(`busy-${i}`, { ...sample, done: false, completedAt: undefined, abort: new AbortController(), subscribers: new Set() })
    assert.equal((await post({ runID: 'over-capacity' })).status, 429)
    assert.equal(streams.length, callsSoFar + 3, 'Capacity rejection must not start model calls')
    console.log('tournament-job-check ok: verified owner, refresh replay, no duplicate calls, explicit stop, restart and disk restore, completed seeds, duplicate designs, timeout, TTL and capacity')
  } finally {
    globalThis.setTimeout = originalTimer
    for (const job of globals.__evoTournamentJobs?.values() || []) job.abort.abort()
    rmSync(dataDir, { recursive: true, force: true })
    delete globals.__evoTournamentJobs
    delete globals.__evoTournamentFixture
  }
}

void check().catch(error => { console.error(error); process.exitCode = 1 })
