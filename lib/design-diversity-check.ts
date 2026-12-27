import assert from 'node:assert/strict'
import { compareAll, compareDesigns, designFingerprint, TOO_SIMILAR } from './design-diversity'

const site = (code: string) => ({ file_path: 'pages/index.tsx', code, files: [] })
const coffee = (font: string, ground: string, words: string) => site(`export default function Page(){return <main className="font-['${font}'] ${ground}">
<section className="mx-auto max-w-4xl py-32"><h1>${words}</h1></section>
<section id="menu" className="grid grid-cols-3 gap-8 border-t"><h2>Menu</h2></section>
<section id="story" className="border-t py-24"><h2>Story</h2></section></main>}`)

const plain = coffee('Inter Tight', 'bg-white text-[#111111]', 'Good coffee')
const recolored = coffee('Inter Tight', 'bg-white text-[#111111]', 'Fresh coffee')
const poster = site(`export default function Page(){return <main className="font-['Archivo_Black'] bg-[#ff3b1f]">
<section className="relative flex min-h-screen items-end rotate-2 border-4"><h1>Wake up</h1></section>
<section id="reviews" className="flex snap-x overflow-x-auto rounded-full bg-[#5b2eff]"><h2>Shouts</h2></section></main>}`)

const same = compareDesigns(designFingerprint(plain), designFingerprint(plain))
assert.ok(same.overall > 0.95, `Identical source is identical (${same.overall})`)
const pairs = compareAll([{ id: 'plain', fragment: plain }, { id: 'recolored', fragment: recolored }, { id: 'poster', fragment: poster }])
assert.equal(pairs.length, 3)
const pair = (a: string, b: string) => pairs.find((p) => p.a === a && p.b === b)!
assert.ok(pair('plain', 'recolored').tooSimilar, 'New words on the same design are still the same design')
assert.ok(!pair('plain', 'poster').tooSimilar && pair('plain', 'poster').overall < TOO_SIMILAR - 0.1)

const bare = site('export default function Page(){return <main>Hello</main>}')
assert.equal(compareDesigns(designFingerprint(bare), designFingerprint(bare)).overall, 0, 'No design evidence is not a finding')

// A shared booking form is a requirement, not a copied design.
const form = '<form data-evo-collection="reservations"><input name="email" /></form></main>'
const withForm = (s: typeof plain) => site(s.code.replace('</main>', form))
const shared = compareDesigns(designFingerprint(withForm(plain)), designFingerprint(withForm(poster)))
assert.ok(shared.overall < TOO_SIMILAR, `Shared function is not duplication (${shared.overall})`)
console.log('design-diversity-check ok: copies detected, different designs and shared functions accepted')
