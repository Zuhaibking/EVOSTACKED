/**
 * Measures how alike two generated sites are, from their real source: fonts, colors, layout and
 * shape vocabulary, hero composition, section order and headings. No model is involved, and
 * shared functionality (forms, products, copy about the business) is not counted as similarity.
 */
import { fragmentSourceFiles, type FragmentSchema } from './schema'

type Source = Partial<Pick<FragmentSchema, 'file_path' | 'code' | 'files'>>
type Vector = Map<string, number>

export type DesignFingerprint = {
  fonts: string[]
  /** Background and text colors, grouped into perceptual families, with their share. */
  colors: Vector
  /** Layout and shape vocabulary of the whole page. */
  layout: Vector
  hero: Vector
  /** What each section is for, in page order. */
  sections: string[]
  headings: string[]
}

export const DIVERSITY_DIMENSIONS = ['typography', 'color', 'layout', 'hero', 'sections', 'copy'] as const
export type DiversityDimension = (typeof DIVERSITY_DIMENSIONS)[number]
export type DesignSimilarity = { overall: number; dimensions: Record<DiversityDimension, number> }
export type DiversityPair<Id extends string = string> = { a: Id; b: Id } & DesignSimilarity & { tooSimilar: boolean }

const WEIGHTS: Record<DiversityDimension, number> = { typography: 0.2, color: 0.2, layout: 0.2, hero: 0.15, sections: 0.15, copy: 0.1 }

/**
 * Calibrated on real outputs (see lib/design-diversity-check.ts): the same direction designed
 * twice lands above this line, different directions land below it.
 */
export const TOO_SIMILAR = 0.5

const add = (v: Vector, key: string, n = 1) => v.set(key, (v.get(key) ?? 0) + n)

// ── Colors ──────────────────────────────────────────────────────────────────────────────────
const TAILWIND_HUES: Record<string, [hue: number, saturation: number]> = {
  slate: [215, 0.16], gray: [220, 0.09], zinc: [240, 0.05], neutral: [0, 0], stone: [30, 0.06],
  red: [0, 0.8], orange: [25, 0.9], amber: [40, 0.9], yellow: [50, 0.9], lime: [84, 0.8], green: [142, 0.7],
  emerald: [160, 0.8], teal: [175, 0.8], cyan: [190, 0.9], sky: [200, 0.9], blue: [217, 0.9], indigo: [239, 0.8],
  violet: [258, 0.85], purple: [271, 0.85], fuchsia: [292, 0.85], pink: [330, 0.8], rose: [350, 0.85],
}

function hexToHsl(hex: string): [number, number, number] {
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255)
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, l = (max + min) / 2
  if (!d) return [0, 0, l]
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return [h * 60, d / (1 - Math.abs(2 * l - 1)), l]
}

/** A name a person would recognise as "the same kind of color". */
function colorFamily([h, s, l]: [number, number, number]): string {
  if (l > 0.985) return 'white'
  if (l > 0.86) return s < 0.12 ? 'white' : h >= 20 && h <= 75 ? 'cream' : `pale-${Math.round(h / 45) % 8}`
  if (l < 0.13) return 'black'
  if (s < 0.14) return l < 0.4 ? 'charcoal' : 'grey'
  if (l < 0.3 && h >= 10 && h <= 50) return 'brown'
  return `${l < 0.35 ? 'deep' : 'hue'}-${Math.round(h / 30) % 12}`
}

function readColors(source: string): Vector {
  const v: Vector = new Map()
  // Backgrounds define how a page looks far more than the color of a line of text.
  for (const m of source.matchAll(/\b(bg|text|border|from|to|fill)-(?:\[#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\]|(black|white)\b|([a-z]+)-(\d{2,3})\b)/g)) {
    const [, use, hex, plain, name, shade] = m
    const hsl: [number, number, number] | null = hex ? hexToHsl(hex)
      : plain ? [0, 0, plain === 'white' ? 1 : 0]
        : TAILWIND_HUES[name] ? [...TAILWIND_HUES[name], Math.max(0.05, 1 - Number(shade) / 1000 - (Number(shade) > 100 ? 0.03 : 0))] : null
    if (hsl) add(v, colorFamily(hsl), use === 'bg' ? 4 : 1)
  }
  for (const m of source.matchAll(/(background(?:-color|Color)?|color)\s*:\s*['"]?#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g)) add(v, colorFamily(hexToHsl(m[2])), m[1].startsWith('background') ? 4 : 1)
  return v
}

// ── Layout vocabulary ───────────────────────────────────────────────────────────────────────
const LAYOUT: [string, RegExp][] = [
  ['two-columns', /\bgrid-cols-2\b|grid-cols-\[[^\]]*_[^\]_]*\]/g], ['three-columns', /\bgrid-cols-3\b/g], ['four-columns', /\bgrid-cols-[456]\b/g],
  ['twelve-grid', /\bgrid-cols-12\b/g], ['col-span', /\bcol-(?:span|start)-\d+/g], ['row-span', /\brow-span-\d/g], ['text-columns', /\bcolumns-[23]\b/g],
  ['horizontal-rail', /\boverflow-x-(?:auto|scroll)\b|\bsnap-x\b/g], ['ruled-rows', /\bdivide-y\b|\bborder-[tby]\b/g], ['thick-border', /\bborder-(?:[2-8]|\[\d+px\])(?!\d)/g],
  ['centered', /\btext-center\b/g], ['pill', /\brounded-full\b/g], ['rounded', /\brounded-(?:lg|xl|2xl|3xl|\[[^\]]+\])/g],
  ['soft-shadow', /\bshadow-(?:sm|md|lg|xl|2xl)\b|\bshadow\b(?!-)/g], ['hard-shadow', /\bshadow-\[\d+px_\d+px_0/g],
  ['rotated', /-?\brotate-(?:\d|\[)/g], ['layered', /\babsolute\b/g], ['sticky', /\bsticky\b/g], ['overlap', /\B-m[trblxy]-\d/g], ['gradient', /\bbg-(?:gradient|linear|radial)-?/g],
  ['uppercase', /\buppercase\b/g], ['italic', /\bitalic\b/g], ['wide-tracking', /\btracking-(?:wide|wider|widest|\[0?\.\d)/g], ['heavy', /\bfont-(?:black|extrabold)\b/g],
  ['light-weight', /\bfont-(?:light|thin|extralight)\b/g], ['full-screen', /\bmin-h-(?:screen|\[\d+s?vh\])/g], ['animated', /\banimate-/g], ['clip-shape', /clip-path|rounded-t-full|rounded-\[50%/g],
  ['disclosure', /<details\b|aria-expanded/g], ['table', /<table\b|<dl\b/g],
]

function readLayout(source: string): Vector {
  const v: Vector = new Map()
  for (const [name, pattern] of LAYOUT) {
    const count = source.match(pattern)?.length ?? 0
    if (count) v.set(name, Math.sqrt(count)) // repeated cards must not drown out rarer structural choices
  }
  return v
}

// ── Sections ────────────────────────────────────────────────────────────────────────────────
const ROLES: [string, RegExp][] = [
  ['nav', /nav|header|masthead|topbar|menu-?bar/i], ['footer', /footer|colophon/i], ['hero', /hero|cover|intro|poster|opening(?!-?hours)/i],
  ['reviews', /review|testimonial|letter|quote|voices|dispatch|praise|customers? say/i], ['pricing', /pric|plan|tier/i], ['faq', /faq|question|answers/i],
  ['booking', /book|reserv|order|checkout|cart|table/i], ['contact', /contact|visit|location|hours|find ?us|inquir|enquir|demo|signup|waitlist|cta/i],
  ['story', /story|about|manifesto|philosoph|origin|heritage|essay|feature-?article/i], ['process', /how|process|method|brew|step|guide|workflow|ritual/i],
  ['offer', /shop|product|menu|collection|catalog|index|feature|service|class|dish|capabilit|range|benefit/i], ['gallery', /gallery|photo|look ?book|spread|scene/i],
]
const roleOf = (text: string) => ROLES.find(([, pattern]) => pattern.test(text))?.[0]

const stripTags = (jsx: string) => jsx.replace(/<[^>]+>/g, ' ').replace(/\{['"`]([^'"`]*)['"`]\}/g, '$1').replace(/\{[^}]*\}/g, ' ').replace(/&\w+;/g, ' ').replace(/\s+/g, ' ').trim()
const headingsOf = (source: string) => [...source.matchAll(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/g)].map((m) => stripTags(m[1])).filter(Boolean)

export function designFingerprint(fragment: Source): DesignFingerprint {
  const files = fragmentSourceFiles(fragment)
  const entry = files[0]?.file_content ?? ''
  const all = files.map((f) => f.file_content).join('\n')
  const byName = new Map(files.slice(1).map((f) => [f.file_path.split('/').pop()!.replace(/\.\w+$/, ''), f.file_content]))
  // Components in the order the entry page renders them, one level deep when a wrapper holds the page.
  const rendered = (source: string) => [...source.matchAll(/<([A-Z]\w*)\b/g)].map((m) => m[1]).filter((name) => byName.has(name))
  let order = rendered(entry)
  const wrapped = order.length === 1 ? rendered(byName.get(order[0])!) : []
  if (wrapped.length) order = wrapped
  // Pages written without section components: read the <section id> marks instead.
  const marks = order.length > 1 ? [] : [...[entry, ...order.map((name) => byName.get(name)!)].join('\n').matchAll(/<section\b[^>]*\bid=["']([\w-]+)/g)].map((m) => m[1])
  const heroName = order.find((name) => roleOf(name) === 'hero') ?? order.find((name) => /<h1\b/.test(byName.get(name)!)) ?? (/<h1\b/.test(entry) ? undefined : order[0])
  const fonts = new Set<string>()
  for (const m of all.matchAll(/family=([A-Za-z0-9+%]+)/g)) fonts.add(decodeURIComponent(m[1]).replace(/\+/g, ' ').toLowerCase())
  for (const m of all.matchAll(/font-\[(?:family-name:)?['"]([^'"\]]+)['"]/g)) fonts.add(m[1].replace(/_/g, ' ').toLowerCase())
  return {
    fonts: [...fonts],
    colors: readColors(all),
    layout: readLayout(all),
    hero: readLayout(heroName ? byName.get(heroName)! : entry),
    sections: (marks.length
      ? marks.map((mark) => roleOf(mark) ?? mark.toLowerCase())
      : order.map((name) => roleOf(name) ?? roleOf(headingsOf(byName.get(name)!).join(' ')) ?? name.toLowerCase())
    ).filter((role) => role !== 'nav' && role !== 'footer'),
    headings: files.flatMap((f) => headingsOf(f.file_content)),
  }
}

// ── Comparison ──────────────────────────────────────────────────────────────────────────────
function cosine(a: Vector, b: Vector): number {
  const dot = [...a].reduce((sum, [key, n]) => sum + n * (b.get(key) ?? 0), 0)
  const size = (v: Vector) => Math.sqrt([...v.values()].reduce((sum, n) => sum + n * n, 0))
  const total = size(a) * size(b)
  return total ? dot / total : a.size === b.size ? 1 : 0
}

function overlap(a: Iterable<string>, b: Iterable<string>): number {
  const x = new Set(a), y = new Set(b)
  const union = new Set([...x, ...y]).size
  return union ? [...x].filter((item) => y.has(item)).length / union : 0
}

/** Longest common subsequence: the same sections in another order are a different page. */
function sameOrder(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0
  const rows = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) rows[i][j] = a[i - 1] === b[j - 1] ? rows[i - 1][j - 1] + 1 : Math.max(rows[i - 1][j], rows[i][j - 1])
  return rows[a.length][b.length] / Math.max(a.length, b.length)
}

const words = (headings: string[]) => headings.join(' ').toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3)

export function compareDesigns(a: DesignFingerprint, b: DesignFingerprint): DesignSimilarity {
  const dimensions: Record<DiversityDimension, number> = {
    typography: a.fonts.length || b.fonts.length ? overlap(a.fonts, b.fonts) : 1, // both on the default font
    color: cosine(a.colors, b.colors),
    layout: cosine(a.layout, b.layout),
    hero: cosine(a.hero, b.hero),
    sections: sameOrder(a.sections, b.sections),
    copy: overlap(words(a.headings), words(b.headings)),
  }
  // What neither source shows says nothing about their likeness: the other dimensions decide.
  const unknown = new Set<DiversityDimension>([
    ...(['colors', 'layout', 'hero'] as const).filter((key) => !a[key].size && !b[key].size).map((key) => (key === 'colors' ? 'color' : key)),
    ...(!a.sections.length && !b.sections.length ? ['sections' as const] : []),
    ...(!a.headings.length && !b.headings.length ? ['copy' as const] : []),
  ])
  const known = DIVERSITY_DIMENSIONS.filter((key) => !unknown.has(key))
  for (const key of unknown) dimensions[key] = 0
  const weight = known.reduce((sum, key) => sum + WEIGHTS[key], 0)
  const overall = unknown.has('color') && unknown.has('layout') ? 0 : known.reduce((sum, key) => sum + WEIGHTS[key] * dimensions[key], 0) / weight
  const round = (n: number) => Math.round(n * 1000) / 1000
  for (const key of DIVERSITY_DIMENSIONS) dimensions[key] = round(dimensions[key])
  return { overall: round(overall), dimensions }
}

/** Every pair of finished candidates. */
export function compareAll<Id extends string>(candidates: { id: Id; fragment: Source }[]): DiversityPair<Id>[] {
  const prints = candidates.map((c) => ({ id: c.id, print: designFingerprint(c.fragment) }))
  return prints.flatMap((a, i) => prints.slice(i + 1).map((b) => {
    const similarity = compareDesigns(a.print, b.print)
    return { a: a.id, b: b.id, ...similarity, tooSimilar: similarity.overall >= TOO_SIMILAR }
  }))
}
