/**
 * Regression checks for the generation → preview reliability fixes (2026-12):
 * provider fallbacks, deterministic icon repair, failure summaries, image references in
 * template literals, carried files on edits and the edit conversation.
 */
import assert from 'node:assert/strict'
import { AI_PROVIDER, BACKUP_MODEL, PRIMARY_MODEL, SERVER_MODELS, isAuthError, providerFailureMessage } from './ai-provider'
import { artDirection, identityGuard } from './art-direction'
import { sanitizeCssModule } from './css-module-safe'
import { fragmentFiles } from './fragment-files'
import { healthFailureSummary } from './candidate-health'
import { withCarriedFiles } from './carried-files'
import { assertEditedFragment } from './schema'
import { missingLucideIcons, repairMissingIcons } from './icon-repair'
import { extractImageQueries, rewriteImageRefs } from './images'
import { toAISDKMessages, toEditMessages, type Message } from './messages'
import { modelAttempts } from './model-fallback'
import { modelRejection } from './models'
import { candidateAttempts, candidateSlot, isCandidateModel } from './candidate-models'
import { VARIANTS, judgeAttempts } from './tournament'
import { classifyOutput, deterministicRepair, errorDetail } from './verify'

// ── One provider, one key ────────────────────────────────────────────────────────────────────
const ids = SERVER_MODELS.map((model) => model.id)
assert.ok(SERVER_MODELS.every((model) => model.providerId === AI_PROVIDER.id), 'Server models all belong to the configured provider')
for (const variant of VARIANTS) {
  const attempts = candidateAttempts(variant.id, {})
  assert.equal(attempts[0].id, candidateSlot(variant.id, {}).id, `${variant.label} starts on its own model`)
  assert.ok(attempts.length >= 2 && new Set(attempts.map((slot) => slot.id)).size === attempts.length, `${variant.label} has a distinct fallback`)
}
assert.equal(new Set(VARIANTS.map((variant) => candidateSlot(variant.id, {}).id)).size, 3, 'Three directions, three models')
assert.deepEqual(candidateSlot('minimal', { EVOSTACK_MODEL_MINIMALIST: 'anthropic/some-model', ANTHROPIC_API_KEY: 'k' }), { id: 'some-model', name: 'some-model', provider: 'anthropic', providerId: 'anthropic' })
assert.equal(candidateSlot('minimal', { EVOSTACK_MODEL_MINIMALIST: 'anthropic/some-model' }).providerId, 'openai', 'A slot without its key falls back to the default')
assert.ok(!isCandidateModel({ id: 'gemini-3.5-flash-lite', providerId: 'google' }, {}), 'Other providers run only when a slot names them')
assert.deepEqual(judgeAttempts([PRIMARY_MODEL.id]).map((seat) => seat.id), [BACKUP_MODEL.id, PRIMARY_MODEL.id], 'A model that did not compete judges first')
assert.deepEqual(judgeAttempts(ids).map((seat) => seat.id), ids)
const gemini = { id: 'gemini-3.5-flash-lite', name: 'Gemini', provider: 'Google', providerId: 'google' }
assert.deepEqual(modelAttempts(PRIMARY_MODEL, {}).map((attempt) => [attempt.model.id, attempt.fallback]), [[PRIMARY_MODEL.id, false], [BACKUP_MODEL.id, true]])
assert.deepEqual(modelAttempts(PRIMARY_MODEL, { apiKey: 'user-key' }).map((attempt) => attempt.model.id), [PRIMARY_MODEL.id], "A caller's own key is never swapped for another model")
for (const model of SERVER_MODELS) assert.equal(modelRejection(model, {}), null, `${model.id} is allowed on the server key`)
assert.equal(modelRejection(gemini, {})?.status, 400, 'Other providers never run, even when their key is in the environment')
assert.equal(modelRejection({ ...gemini, id: 'minimaxai/minimax-m3.1-flash', providerId: 'nvidia' }, {})?.status, 400)
assert.equal(modelRejection(gemini, { apiKey: 'user-key' })?.status, 400)
const invalidKey = { statusCode: 400, message: 'API key not valid. Please pass a valid API key.' }
assert.ok(isAuthError(invalidKey) && isAuthError({ message: 'Failed after 2 attempts', lastError: { statusCode: 401 } }))
assert.ok(!isAuthError({ statusCode: 429, message: 'You exceeded your current quota' }) && !isAuthError({ statusCode: 400, message: 'Invalid schema' }))
assert.match(providerFailureMessage(invalidKey, 'M')!, /OpenAI rejected the API key.*OPENAI_API_KEY/)
assert.match(providerFailureMessage({ message: 'Failed', lastError: { statusCode: 429 } }, 'M')!, /M has reached the request limit/)
assert.equal(providerFailureMessage(new Error('Web projects require a reusable component'), 'M'), null, 'Validation failures keep their own message')

// The three directions are told different things, and each names its own fonts.
const directions = VARIANTS.map((variant) => artDirection(variant.id))
assert.equal(new Set(directions).size, 3)
assert.match(directions[0], /Inter Tight/); assert.match(directions[1], /Playfair Display/); assert.match(directions[2], /Bricolage Grotesque/)
assert.match(identityGuard('rich'), /Editorial/); assert.equal(identityGuard(undefined), '')

// ── Icons missing from lucide-react (brand icons were removed in 1.x) ───────────────────────
const tsc = `components/Footer.tsx:2:10: error TS2305: Module '"lucide-react"' has no exported member 'Instagram'.
components/Footer.tsx:2:21: error TS2305: Module '"lucide-react"' has no exported member 'Twitter'.
components/layout/Layout.tsx(3,18): error TS2305: Module '"lucide-react"' has no exported member 'Linkedin'.
components/Menu.tsx:1:10: error TS2724: '"lucide-react"' has no exported member named 'CoffeeBean'. Did you mean 'Coffee'?
components/Menu.tsx:1:22: error TS2305: Module '"lucide-react"' has no exported member 'Imaginary'.
pages/index.tsx:9:3: error TS2322: Type 'string' is not assignable to type 'number'.`
assert.deepEqual(missingLucideIcons(tsc).map((row) => `${row.file}:${row.name}${row.suggestion ? `>${row.suggestion}` : ''}`), [
  'components/Footer.tsx:Instagram', 'components/Footer.tsx:Twitter', 'components/layout/Layout.tsx:Linkedin', 'components/Menu.tsx:CoffeeBean>Coffee', 'components/Menu.tsx:Imaginary',
])
const project = [
  { file_path: 'pages/index.tsx', file_content: "import Footer from '@/components/Footer'\nexport default function Page(){return <Footer/>}" },
  { file_path: 'components/Footer.tsx', file_content: "import React from 'react';\nimport { Instagram, Twitter as Bird, Mail } from 'lucide-react';\nexport default function Footer(){return <footer><Instagram size={20}/><Bird/><Mail/></footer>}" },
  { file_path: 'components/layout/Layout.tsx', file_content: "import {\n  Linkedin,\n} from \"lucide-react\"\nexport default function Layout(){return <Linkedin className=\"h-4\"/>}" },
  { file_path: 'components/Menu.tsx', file_content: "import { CoffeeBean, Imaginary, Star } from 'lucide-react'\nexport default function Menu(){return <><CoffeeBean/><Imaginary/><Star/></>}" },
]
const repaired = repairMissingIcons(project, tsc)!
assert.deepEqual(repaired.names.sort(), ['CoffeeBean', 'Instagram', 'Linkedin', 'Twitter'])
const file = (files: { file_path: string; file_content: string }[], path: string) => files.find((f) => f.file_path === path)!.file_content
assert.match(file(repaired.files, 'components/Footer.tsx'), /import \{ Mail \} from 'lucide-react';\nimport \{ Instagram, Twitter as Bird \} from '\.\/BrandIcons';/)
assert.match(file(repaired.files, 'components/layout/Layout.tsx'), /import \{ Linkedin \} from "\.\.\/BrandIcons";/, 'Nested files import the module relatively; an emptied lucide import is removed')
assert.doesNotMatch(file(repaired.files, 'components/layout/Layout.tsx'), /lucide-react/)
assert.match(file(repaired.files, 'components/Menu.tsx'), /import \{ Coffee as CoffeeBean, Imaginary, Star \} from 'lucide-react'/, "A misspelt icon takes the compiler's suggestion; an unknown one is left for the model repair")
const brands = file(repaired.files, 'components/BrandIcons.tsx')
assert.match(brands, /^\/\/ evo-brand-icons: Instagram, Linkedin, Twitter\n/)
assert.match(brands, /export const Instagram = mark\("Instagram", "M[^"]{200,}"\)/, 'Brand marks are real SVG paths, not stubs')
assert.match(brands, /export const Linkedin = monogram\("LinkedIn", "in"\)/, 'A brand without a licensed mark becomes an honest monogram')
assert.equal(file(repaired.files, 'pages/index.tsx'), project[0].file_content, 'Unrelated files are untouched')
// A later attempt extends the same module instead of replacing its earlier exports.
const second = repairMissingIcons(repaired.files, `pages/index.tsx:1:10: error TS2305: Module '"lucide-react"' has no exported member 'Github'.`.replace('pages/index.tsx', 'components/Menu.tsx'))
assert.equal(second, null, 'Nothing to rewrite when the file does not import the reported name')
const withGithub = repaired.files.map((f) => f.file_path === 'components/Menu.tsx' ? { ...f, file_content: `import { Github } from 'lucide-react'\n${f.file_content}` } : f)
const merged = repairMissingIcons(withGithub, `components/Menu.tsx:1:10: error TS2305: Module '"lucide-react"' has no exported member 'Github'.`)!
assert.match(file(merged.files, 'components/BrandIcons.tsx'), /^\/\/ evo-brand-icons: Github, Instagram, Linkedin, Twitter\n/)
assert.equal(merged.files.filter((f) => /BrandIcons/.test(f.file_path)).length, 1)
// An authored components/BrandIcons.tsx is never overwritten.
const taken = repairMissingIcons([...project, { file_path: 'components/BrandIcons.tsx', file_content: 'export const Mine = 1' }], tsc)!
assert.equal(file(taken.files, 'components/BrandIcons.tsx'), 'export const Mine = 1')
assert.ok(taken.files.some((f) => f.file_path === 'components/EvoBrandIcons.tsx'))
assert.equal(repairMissingIcons(project, 'pages/index.tsx:9:3: error TS2322: Type mismatch.'), null)
assert.equal(repairMissingIcons(project, `components/Menu.tsx:1:22: error TS2305: Module '"lucide-react"' has no exported member 'Imaginary'.`), null, 'Unknown icon without a suggestion: no guess')
// The repair loop's single entry point picks it up.
const viaLoop = deterministicRepair(project, classifyOutput(tsc, 'build'))!
assert.ok(viaLoop.some((f) => f.file_path === 'components/BrandIcons.tsx'))

// ── Compile errors models repeat ────────────────────────────────────────────────────────────
const cssModule = ':root { --ink: #111; }\nhtml, body { margin: 0 }\n.page { color: red }\n* , h1 { padding: 0 }\n@media (min-width: 1px) { a:hover { color: blue } }\n@keyframes spin { from { rotate: 0deg } to { rotate: 1turn } }'
assert.equal(sanitizeCssModule('styles/Home.module.css', cssModule), '.page{ --ink: #111; }\n.page, .page{ margin: 0 }\n.page { color: red }\n.page *, .page h1{ padding: 0 }\n@media (min-width: 1px) { .page a:hover{ color: blue } }\n@keyframes spin { from { rotate: 0deg } to { rotate: 1turn } }')
assert.equal(sanitizeCssModule('styles/globals.css', cssModule), cssModule)
assert.deepEqual(fragmentFiles({ file_path: 'pages/index.tsx', code: 'export default function P(){return null}', files: [{ file_path: 'data/icons.ts', file_content: 'export const icons = [<svg key="a" />]' }, { file_path: 'data/plain.ts', file_content: 'export const n: Array<number> = [1]' }] }).map((f) => f.file_path), ['pages/index.tsx', 'data/icons.tsx', 'data/plain.ts'])

// ── Failure details reach the user ──────────────────────────────────────────────────────────
assert.equal(errorDetail(tsc), `components/Footer.tsx:2:10: error TS2305: Module '"lucide-react"' has no exported member 'Instagram'.`)
assert.equal(errorDetail('<html><body><pre>Module not found: Can&#x27;t resolve ./Hero</pre></body></html>'), 'Module not found: Can&#x27;t resolve ./Hero')
assert.equal(errorDetail('<!DOCTYPE html><html><body>ok</body></html>'), '')
const log = ['[EvoStack][VERIFY] Site', '[EvoStack][REPAIR] Attempt 1/3', '[EvoStack][ERROR] TYPESCRIPT_ERROR', '[EvoStack][FILE] components/Layout.tsx', "[EvoStack][DETAIL] components/Layout.tsx:3:18: error TS2305: Module '\"lucide-react\"' has no exported member 'Linkedin'.", '[EvoStack][STATE] REPAIRING', '[EvoStack][RESULT] FAILED']
assert.equal(healthFailureSummary(log), "TYPESCRIPT_ERROR in components/Layout.tsx\ncomponents/Layout.tsx:3:18: error TS2305: Module '\"lucide-react\"' has no exported member 'Linkedin'.\nAutomatic repair did not fix it after 1 attempt.")
assert.equal(healthFailureSummary(['Hydration failed']), 'Hydration failed', 'Logs without structured lines keep their tail')
assert.equal(healthFailureSummary(undefined), '')

// ── Image references inside template literals ───────────────────────────────────────────────
const jsx = "<img src={`evo-image://portrait of a person ${review.author.toLowerCase()}`} />\n<div style={{ backgroundImage: `url('evo-image://moody coffee roasting')` }} />\n.a{background:url(evo-image://beach sunset)}"
const queries = extractImageQueries(jsx)
assert.deepEqual(queries, ['portrait of a person', 'moody coffee roasting', 'beach sunset'])
assert.equal(
  rewriteImageRefs(jsx, new Map(queries.map((query, index) => [query, `/evo-images/f${index}.jpg`]))),
  "<img src={`/evo-images/f0.jpg`} />\n<div style={{ backgroundImage: `url('/evo-images/f1.jpg')` }} />\n.a{background:url(/evo-images/f2.jpg)}",
  'No stray `)}` is left behind the resolved path',
)

// ── Edits keep files the model left out ─────────────────────────────────────────────────────
const before = { file_path: 'pages/index.tsx', code: "import Hero from '@/components/Hero'\nimport Menu from '../components/Menu'", files: [
  { file_path: 'components/Hero.tsx', file_content: "import s from './Hero.module.css'\nimport { items } from '@/data/content'\nexport default function Hero(){return null}" },
  { file_path: 'components/Hero.module.css', file_content: '.a{}' },
  { file_path: 'components/Menu.tsx', file_content: "import type { Item } from '../data/content'\nexport default function Menu(){return null}" },
  { file_path: 'data/content.ts', file_content: 'export const items = []' },
  { file_path: 'components/Unused.tsx', file_content: 'export default function Unused(){return null}' },
] }
const partialEdit = { file_path: 'pages/index.tsx', code: `${before.code}\nimport { Button } from '@/components/ui/button'`, files: [
  { file_path: 'components/Menu.tsx', file_content: "import type { Item } from '../data/content'\nexport default function Menu(){return 'edited'}" },
] }
const carried = withCarriedFiles(partialEdit, before)
assert.deepEqual(carried.files.map((f) => f.file_path).sort(), ['components/Hero.module.css', 'components/Hero.tsx', 'components/Menu.tsx', 'data/content.ts'], 'Imported files (transitively, type-only and styles) are kept; unimported and template files are not')
assert.match(carried.files.find((f) => f.file_path === 'components/Menu.tsx')!.file_content, /edited/, 'The edited file wins')
assert.equal(withCarriedFiles(before, before), before, 'A complete project is returned untouched')
assert.equal(withCarriedFiles(partialEdit, undefined), partialEdit)
// A file sent back blank means "unchanged"; a new file must never be blank.
const paths = [before.file_path, ...before.files.map((f) => f.file_path)]
const blanked = { ...before, commentary: '', title: 'Edit', description: '', template: 'nextjs-developer', additional_dependencies: [], has_additional_dependencies: false, install_dependencies_command: '', port: 3000, files: before.files.map((f, i) => (i ? { ...f, file_content: ' ' } : f)) }
assert.ok(assertEditedFragment(blanked, paths))
assert.deepEqual(withCarriedFiles(blanked, before).files, before.files, 'Blank files get their previous source back')
assert.equal(withCarriedFiles({ ...before, code: ' ' }, before).code, before.code)
assert.throws(() => assertEditedFragment({ ...blanked, files: [...before.files, { file_path: 'components/Faq.tsx', file_content: ' ' }] }, paths), /new file components\/Faq/)
assert.throws(() => assertEditedFragment({ ...blanked, code: '', files: before.files.map((f) => ({ ...f, file_content: ' ' })) }, paths), /did not change/)

// ── An edit is sent the brief, the project on screen and the request — nothing else ─────────
const fragment = (title: string, body: string) => ({ title, commentary: `About ${title}`, template: 'nextjs-developer', file_path: 'pages/index.tsx', code: `export default function Page(){return '${body}'}`, files: [{ file_path: 'components/Hero.tsx', file_content: `export default function Hero(){return '${body}'}` }] })
const answer = (object: ReturnType<typeof fragment>): Message => ({ role: 'assistant', content: [{ type: 'text', text: object.commentary }, { type: 'code', text: object.code }], object })
const ask = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }] })
const history: Message[] = [ask('Build a coffee site'), answer(fragment('Editorial', 'EDITORIAL-V1')), ask('Change the headline'), answer(fragment('Editorial', 'EDITORIAL-V2')), ask('Add a parking note')]
const onScreen = fragment('Minimalist', 'MINIMALIST-WITH-INSPECT-EDIT')
const context = toEditMessages(history, onScreen)
assert.deepEqual(context.map((message) => message.role), ['user', 'assistant', 'user'])
const sent = JSON.stringify(toAISDKMessages(context))
assert.match(sent, /Build a coffee site/)
assert.match(sent, /Add a parking note/)
assert.match(sent, /MINIMALIST-WITH-INSPECT-EDIT[\s\S]*FILE: components\/Hero\.tsx/, 'The project on screen, with every file, is the version being edited')
assert.doesNotMatch(sent, /EDITORIAL-V1|EDITORIAL-V2|Change the headline/, 'Sources and requests of other directions never reach the edit')
assert.equal(toEditMessages(history, undefined), history)
assert.deepEqual(toEditMessages([ask('Build a coffee site')], onScreen), [ask('Build a coffee site')], 'A first generation is sent as it is')

console.log('reliability-check ok: single-provider lineup/judge/utility models, auth and quota errors, own-key isolation, lucide brand-icon repair, failure summaries, template-literal image refs, carried edit files and candidate-scoped edit context')
