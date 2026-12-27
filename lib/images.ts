import { createHash } from 'node:crypto'
import type { WrittenFile } from './fragment-files'
import { searchCleveland } from './images-cleveland'
import { searchMet } from './images-met'
import { searchOpenverse } from './images-openverse'
import { searchWikimedia } from './images-wikimedia'
import {
  IMAGE_DIR,
  IMAGE_PUBLIC,
  IMAGE_SCHEME,
  IMAGE_UA,
  isSafeImageUrl,
  type ImageCandidate,
} from './images-shared'

export {
  IMAGE_DIR,
  IMAGE_PUBLIC,
  IMAGE_SCHEME,
  IMAGE_UA,
  isSafeImageUrl,
  type ImageCandidate,
} from './images-shared'

// A reference may sit in a template literal: `evo-image://portrait of ${person.name}`. The whole
// reference, interpolations included, is one match, so the rewrite never leaves a stray `)}`
// behind the resolved path (that produced src="/evo-images/x.jpg)}" and broken images).
const REF_RE = /evo-image:\/\/((?:\$\{[^}\r\n]*\}|[^"'`\r\n)])+)/gi
const MIN_BYTES = 2048
const MAX_BYTES = 2.5 * 1024 * 1024
const MAX_REDIRECTS = 5
const DOWNLOAD_TRIES = 5
const IMAGE_QUERY_CONCURRENCY = 3

export type ImageAsset = {
  query: string
  file: string
  path: string
  publicPath: string
  bytes: Uint8Array
  mime: string
  source: string
  sourcePage?: string
  creator?: string
  creatorUrl?: string
  license?: string
  licenseVersion?: string
  licenseUrl?: string
}

export type ImageManifestEntry = {
  query: string
  file: string
  source: string
  sourcePage?: string
  creator?: string
  creatorUrl?: string
  license?: string
  licenseVersion?: string
  licenseUrl?: string
}

export type ImageBinary = {
  file_path: string
  data: ArrayBuffer
}

export type ResolveImagesResult = {
  files: WrittenFile[]
  binaries: ImageBinary[]
  assets: ImageAsset[]
  manifest: ImageManifestEntry[]
}

export function extractImageQueries(code: string): string[] {
  if (!code || !code.includes(IMAGE_SCHEME)) return []
  const found: string[] = []
  const seen = new Set<string>()
  REF_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = REF_RE.exec(code))) {
    const query = normalizeQuery(m[1])
    if (!query || seen.has(query)) continue
    seen.add(query)
    found.push(query)
  }
  return found
}

/** The searchable text of a reference: runtime interpolations cannot be searched, so only the literal words count. */
export function normalizeQuery(raw: string): string {
  return raw.replace(/\$\{[^}\r\n]*\}/g, ' ').replace(/\s+/g, ' ').trim()
}

export function rewriteImageRefs(
  code: string,
  resolved: Map<string, string>,
): string {
  if (!code || !code.includes(IMAGE_SCHEME)) return code
  const next = code.replace(REF_RE, (full, raw: string) => {
    const query = normalizeQuery(raw)
    return resolved.get(query) || full
  })
  if (!next.includes(IMAGE_SCHEME)) return next
  return omitUnresolvedImageRefs(next)
}

function omitUnresolvedImageRefs(code: string): string {
  let out = code.replace(
    /url\(\s*(?:evo-image:\/\/[^)]+|['"]evo-image:\/\/[^'"]*['"])\s*\)/gi,
    'none',
  )
  out = out.replace(
    /<(img|Image)\b[^>]*\bsrc\s*=\s*(?:\{\s*)?(['"`])evo-image:\/\/[^'"`]*\2(?:\s*\})?[^>]*\/?>/gi,
    '',
  )
  REF_RE.lastIndex = 0
  return out.replace(REF_RE, '')
}

export function rankCandidates(
  query: string,
  candidates: ImageCandidate[],
): ImageCandidate[] {
  const words = queryWords(query)
  const scored = candidates
    .filter((c) => c.url && isSafeImageUrl(c.url))
    .map((c) => ({
      c,
      score: scoreCandidate(c, words),
      hits: words.filter((w) => (c.title || '').toLowerCase().includes(w))
        .length,
    }))
    .sort((a, b) => b.score - a.score || b.hits - a.hits)
  const matched = scored.filter((x) => x.hits > 0)
  return (matched.length ? matched : scored).map((x) => x.c)
}

export function validateImageBytes(
  bytes: Uint8Array,
  contentType: string,
): { mime: string; ext: string } | null {
  if (!bytes || bytes.byteLength < MIN_BYTES || bytes.byteLength > MAX_BYTES) {
    return null
  }
  if (looksLikeHtml(bytes)) return null
  const magic = sniffImage(bytes)
  if (!magic) return null
  const ct = contentType.split(';')[0].trim().toLowerCase()
  if (ct && !ct.startsWith('image/') && ct !== 'application/octet-stream') {
    return null
  }
  if (ct.startsWith('image/') && ct !== 'image/svg+xml') {
    const fromCt = extForMime(ct)
    if (fromCt) return { mime: ct, ext: fromCt }
  }
  return magic
}

/**
 * The photo already chosen for a query. Every edit builds a new preview and asks for the same
 * photos again; searching again could return a different picture on a page nobody asked to change.
 * ponytail: per process and capped; after a restart the queries are searched once more.
 */
const chosenPhotos = new Map<string, ImageAsset>()
const CHOSEN_LIMIT = 150
/** Photos in use per project, so the candidates of one brief do not all show the same picture. */
const projectPhotos = new Map<string, Set<string>>()

function photosOf(project: string): Set<string> {
  const used = projectPhotos.get(project) ?? new Set<string>()
  projectPhotos.delete(project)
  projectPhotos.set(project, used)
  if (projectPhotos.size > 50) projectPhotos.delete(projectPhotos.keys().next().value!)
  return used
}

export async function resolveImages(
  files: WrittenFile[],
  parentSignal?: AbortSignal,
  scope?: { project: string; candidate: string },
): Promise<ResolveImagesResult> {
  const queries = Array.from(
    new Set(files.flatMap((f) => extractImageQueries(f.file_content))),
  )
  if (!queries.length) {
    return { files, binaries: [], assets: [], manifest: [] }
  }

  const byQuery = new Map<string, ImageAsset>()
  const byUrl = new Map<string, ImageAsset>()
  // Photos are optional; their shared budget cannot postpone a working preview.
  const photoDeadline = AbortSignal.timeout(30_000)
  const signal = parentSignal ? AbortSignal.any([parentSignal, photoDeadline]) : photoDeadline
  let onAbort = () => {}
  const stopped = new Promise<null>(resolve => {
    onAbort = () => resolve(null)
    signal.addEventListener('abort', onAbort, { once: true })
  })

  const theme = imageTheme(queries)
  const taken = scope ? photosOf(scope.project) : new Set<string>()
  const keyOf = (query: string) => (scope ? JSON.stringify([scope.project, scope.candidate, query]) : query)
  const outcomes: (ImageAsset | null | undefined)[] = new Array(queries.length)
  let nextQuery = 0
  const runQuery = async () => {
    while (!signal.aborted) {
      const index = nextQuery++
      if (index >= queries.length) return
      const query = queries[index]
      try {
        // Snapshot so in-flight queries keep today's provider order and cannot
        // steal a photo another query has not finished selecting.
        const known = chosenPhotos.get(keyOf(query))
        if (known) taken.add(known.source)
        const asset = known ?? await Promise.race([resolveOne(query, new Map(byUrl), signal, theme, taken), stopped])
        if (signal.aborted) return
        if (asset && !known) {
          chosenPhotos.set(keyOf(query), asset)
          if (chosenPhotos.size > CHOSEN_LIMIT) chosenPhotos.delete(chosenPhotos.keys().next().value!)
        }
        outcomes[index] = asset
        if (asset) byUrl.set(asset.source, asset)
        else console.warn(`[images] omitted: no real image for "${query}"`)
      } catch (err) {
        if (signal.aborted) return
        outcomes[index] = null
        console.warn(`[images] omitted: no real image for "${query}"`)
        console.warn('[images] failed', err instanceof Error ? err.message : err)
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(IMAGE_QUERY_CONCURRENCY, queries.length) }, () => runQuery()))
  } finally { signal.removeEventListener('abort', onAbort) }

  // Nothing relevant was found: repeat the closest photo of this site rather than show an
  // unrelated one or leave an empty frame.
  const found = outcomes.filter((asset): asset is ImageAsset => Boolean(asset))
  const uses = new Map<string, number>()
  for (let index = 0; index < queries.length && found.length; index++) {
    if (outcomes[index]) continue
    const words = subjectWords(queries[index])
    const rank = (asset: ImageAsset) => subjectWords(asset.query).filter((word) => words.includes(word)).length * 2 - (uses.get(asset.source) ?? 0) * 3
    const best = found.reduce((a, b) => (rank(b) > rank(a) ? b : a))
    uses.set(best.source, (uses.get(best.source) ?? 0) + 1)
    outcomes[index] = { ...best, query: queries[index] }
    console.log(`[images] no match for "${queries[index]}" — repeating ${best.file}`)
  }

  // Same dedup as the old sequential loop: the earliest query keeps the file.
  const seenSource = new Map<string, ImageAsset>()
  for (let index = 0; index < queries.length; index++) {
    const asset = outcomes[index]
    if (!asset) continue
    const earlier = seenSource.get(asset.source)
    const chosen = earlier ? { ...earlier, query: queries[index] } : asset
    byQuery.set(queries[index], chosen)
    if (!earlier) seenSource.set(asset.source, asset)
  }

  const publicByQuery = new Map<string, string>()
  Array.from(byQuery.entries()).forEach(([query, asset]) => {
    publicByQuery.set(query, asset.publicPath)
  })

  const rewritten = files.map((f) => ({
    ...f,
    file_content: rewriteImageRefs(f.file_content, publicByQuery),
  }))

  const assets = uniqueAssets(Array.from(byQuery.values()))
  const manifest: ImageManifestEntry[] = Array.from(byQuery.values()).map((a) => ({
    query: a.query,
    file: a.file,
    source: a.source,
    sourcePage: a.sourcePage,
    creator: a.creator,
    creatorUrl: a.creatorUrl,
    license: a.license,
    licenseVersion: a.licenseVersion,
    licenseUrl: a.licenseUrl,
  }))

  if (manifest.length) {
    rewritten.push({
      file_path: `${IMAGE_DIR}/manifest.json`,
      file_content: `${JSON.stringify(manifest, null, 2)}\n`,
    })
  }

  return {
    files: rewritten,
    binaries: assets.map((a) => ({
      file_path: a.path,
      data: toArrayBuffer(a.bytes),
    })),
    assets,
    manifest,
  }
}

async function resolveOne(
  query: string,
  byUrl: Map<string, ImageAsset>,
  signal: AbortSignal,
  theme: string | null = null,
  taken: Set<string> = new Set(),
): Promise<ImageAsset | null> {
  console.log(`[images] query: ${query}`)
  const attempts = themedQueries(query, theme)
  // Relevant photos only, unused ones first.
  const pick = (candidates: ImageCandidate[]) => {
    const ranked = rankCandidates(query, candidates.filter((c) => isRelevantPhoto(c, query, theme)))
    return [...ranked.filter((c) => !taken.has(c.url)), ...ranked.filter((c) => taken.has(c.url))]
  }

  for (const q of attempts) {
    signal.throwIfAborted()
    const openverse = pick(await searchOpenverse(q, signal))
    const fromOpen = await pickDownload(query, 'openverse', openverse, byUrl, signal, taken)
    if (fromOpen) return fromOpen
  }

  console.log('[images] fallback: wikimedia')
  for (const q of attempts) {
    signal.throwIfAborted()
    const wiki = pick(await searchWikimedia(q, signal))
    const fromWiki = await pickDownload(query, 'wikimedia', wiki, byUrl, signal, taken)
    if (fromWiki) return fromWiki
  }

  // The Met and Cleveland are art collections: only useful when the page asks for art.
  if (!ART_QUERY.test(query)) return null

  console.log('[images] fallback: met')
  for (const q of attempts) {
    signal.throwIfAborted()
    const met = pick(await searchMet(q, signal))
    const fromMet = await pickDownload(query, 'met', met, byUrl, signal, taken)
    if (fromMet) return fromMet
  }

  console.log('[images] fallback: cleveland')
  for (const q of attempts) {
    signal.throwIfAborted()
    const cleveland = pick(await searchCleveland(q, signal))
    const fromCleveland = await pickDownload(query, 'cleveland', cleveland, byUrl, signal, taken)
    if (fromCleveland) return fromCleveland
  }
  return null
}

const ART_QUERY = /\b(paintings?|artworks?|sculptures?|engravings?|museum|drawings?|etchings?|illustrations?|posters?|antique|statues?)\b/i
/** Scans and archive material that full-text search returns for almost any word. */
const NOT_A_PHOTO = /\b(LCCN\d*|internet archive|book illustrations?|book images?|biodiversity heritage|engravings?|lithographs?|etchings?|paintings?|drawings?|manuscripts?|title pages?|posters?|follies|magazine covers?|advertis\w+|newspapers?|catalogs?|catalogues?|census|official portrait|postage stamps?|logos?|diagrams?|maps? of|coats? of arms|screenshots?)\b|-IA\)|\bv\d+n\d+\b/i

/** "Dharma Specialty Coffee, North Road" is a picture of a shopfront, not of coffee. */
const STREET_VIEW = /\b(road|street|avenue|facade|storefront|shopfront|shop front|exterior|buildings?|station|halloween|costumes?)\b/i

/** Finds, museum pieces and period prints: right word, wrong picture for a living business. */
const ARCHIVE_PIECE = /\b(fragments?|sherds?|\w+sherd|shards?|excavat\w+|archaeolog\w+|neolithic|(iron|bronze|stone) age|medieval|roman|ancient|centur(y|ies)|reservation|tribes?|tribal|native american|1[0-8]\d\d|19[0-6]\d)\b/i

/**
 * Words that describe rather than name the subject. "Indian" alone matched a mountain beside an
 * Indian Reservation, and "woman portrait" matches any archive, so they never prove relevance.
 */
const QUALIFIERS = new Set('indian italian french japanese chinese thai mexican spanish greek turkish korean vietnamese american british english german african asian european mediterranean cornish woman women man men person people portrait hand owner documentary editorial overhead closeup close natural warm contemporary handmade artisan single fresh'.split(' '))

const stem = (word: string) => (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word)

/** The words of a query that say what is in the picture. */
function subjectWords(query: string): string[] {
  return [...new Set(queryWords(query).filter(isAnchorWord).map(stem))]
}

/** What the whole site is about: the subject word shared by at least half of its photo queries. */
export function imageTheme(queries: string[]): string | null {
  if (queries.length < 3) return null
  const counts = new Map<string, number>()
  for (const query of queries) for (const word of subjectWords(query)) if (!QUALIFIERS.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1)
  const [word, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? ['', 0]
  return count >= queries.length / 2 ? word : null
}

/**
 * One matching word is not relevance: "Costa Rica coffee bag" matched a toucan photographed in
 * Costa Rica. A photo must show the site's subject when the query names it, and otherwise at
 * least two of the query's subject words. Descriptions mention too much to count.
 */
export function isRelevantPhoto(c: ImageCandidate, query: string, theme: string | null): boolean {
  const text = [c.title || '', ...(c.tags || [])].join(' ')
  if (!ART_QUERY.test(query) && NOT_A_PHOTO.test(`${text} ${c.description || ''}`)) return false
  if (!ART_QUERY.test(query) && ARCHIVE_PIECE.test(text) && !ARCHIVE_PIECE.test(query)) return false
  // Geograph is a survey of British places: its restaurant pictures are building exteriors.
  if ((STREET_VIEW.test(c.title || '') || /geograph/i.test(c.url)) && !STREET_VIEW.test(query)) return false
  // On Wikimedia Commons, PNG/SVG/GIF files are nearly always diagrams, logos or screenshots.
  if (c.provider === 'wikimedia' && /\.(png|svg|gif)(\.|\?|$)/i.test(c.url)) return false
  const all = subjectWords(query)
  if (!all.length) return true
  const named = all.filter((word) => !QUALIFIERS.has(word))
  const words = named.length ? named : all
  const present = new Set(textTokens(text).map(stem))
  if (theme && words.includes(theme)) return present.has(theme)
  return words.filter((word) => present.has(word)).length >= Math.min(2, words.length)
}

/** Full-text search needs every word to match, so a themed query also tries short "subject + detail" pairs. */
function themedQueries(query: string, theme: string | null): string[] {
  const all = searchQueries(query)
  const words = subjectWords(query)
  if (!theme || !words.includes(theme)) return all
  const pairs = words.filter((word) => word !== theme).map((word) => `${theme} ${word}`)
  const kept = all.filter((q) => textTokens(q).map(stem).includes(theme)).slice(0, 3)
  return [...new Set([...kept, ...pairs.slice(-4).reverse(), theme])]
}

const MAX_SEARCH_VARIANTS = 8

const PHOTO_WORDS = new Set([
  'photo',
  'photograph',
  'image',
  'picture',
  'real',
])
const FILLER_WORDS = new Set(['product', 'products'])
const STOP_WORDS = new Set([
  'a',
  'an',
  'the',
  'of',
  'and',
  'or',
  'for',
  'to',
  'in',
  'on',
])
const WEAK_WORDS = new Set([
  'luxury',
  'modern',
  'beautiful',
  'premium',
  'black',
  'white',
  'red',
  'blue',
  'green',
  'gold',
  'silver',
  'yellow',
  'orange',
  'pink',
  'purple',
  'grey',
  'gray',
  'brown',
  'beige',
  'navy',
  'dark',
  'light',
  'bright',
  'soft',
  'clean',
  'simple',
  'abstract',
  'colorful',
  'colourful',
  'minimalist',
  'elegant',
  'professional',
  'vintage',
  'rustic',
  'sleek',
  'stylish',
  'trendy',
  'cute',
  'cool',
  'nice',
  'new',
  'old',
  'best',
  'top',
  'empty',
  'blank',
  'isolated',
  'stunning',
  'gorgeous',
  'amazing',
  'high',
  'quality',
  'studio',
  'commercial',
  'closeup',
  'shot',
  'view',
  'background',
  'backdrop',
  'mockup',
  'template',
  'aesthetic',
  'wallpaper',
  'stock',
])

export function searchQueries(query: string): string[] {
  const q = query.trim()
  const out: string[] = []
  const add = (s: string) => {
    const n = s.replace(/\s+/g, ' ').trim()
    if (!n || out.length >= MAX_SEARCH_VARIANTS) return
    if (out.some((x) => x.toLowerCase() === n.toLowerCase())) return
    out.push(n)
  }
  const addTokens = (tokens: string[], kind: 'any' | 'bigram' = 'any') => {
    if (kind === 'bigram' ? !isUsefulBigram(tokens) : !isUsefulVariant(tokens)) {
      return
    }
    add(tokens.join(' '))
  }

  add(q)

  const raw = query.split(/[^a-zA-Z0-9]+/).filter(Boolean)
  const core = raw.filter((t) => !isStopWord(t) && !isPhotoWord(t))
  addTokens(core)

  const tight = core.filter((t) => !isFillerWord(t))
  addTokens(tight)

  peelLeading(tight, addTokens)
  for (let i = 0; i + 2 <= core.length; i++) {
    addTokens(core.slice(i, i + 2), 'bigram')
  }
  peelTrailing(tight, addTokens)
  peelTrailing(core, addTokens)
  peelLeading(core, addTokens)
  for (let n = 3; n >= 2; n--) {
    for (let i = 0; i + n <= tight.length; i++) {
      addTokens(tight.slice(i, i + n), n === 2 ? 'bigram' : 'any')
    }
  }
  const anchors = tight.filter(isAnchorWord)
  if (anchors.length >= 2) {
    addTokens([anchors[0], anchors[anchors.length - 1]], 'bigram')
  }
  return out
}

function peelLeading(
  tokens: string[],
  addTokens: (tokens: string[], kind?: 'any' | 'bigram') => void,
) {
  let next = tokens.slice()
  while (next.length > 2 && isWeakWord(next[0])) {
    next = next.slice(1)
    addTokens(next)
  }
}

function peelTrailing(
  tokens: string[],
  addTokens: (tokens: string[], kind?: 'any' | 'bigram') => void,
) {
  let next = tokens.slice()
  while (next.length > 2) {
    next = next.slice(0, -1)
    addTokens(next)
  }
}

function isPhotoWord(t: string): boolean {
  return PHOTO_WORDS.has(t.toLowerCase())
}

function isFillerWord(t: string): boolean {
  return FILLER_WORDS.has(t.toLowerCase())
}

function isStopWord(t: string): boolean {
  return STOP_WORDS.has(t.toLowerCase())
}

function isWeakWord(t: string): boolean {
  return WEAK_WORDS.has(t.toLowerCase())
}

function isAnchorWord(t: string): boolean {
  if (/\d/.test(t)) return true
  return !isStopWord(t) && !isPhotoWord(t) && !isFillerWord(t) && !isWeakWord(t)
}

function isUsefulVariant(tokens: string[]): boolean {
  return tokens.length >= 2 && tokens.some(isAnchorWord)
}

function isUsefulBigram(tokens: string[]): boolean {
  return isUsefulVariant(tokens) && !isFillerWord(tokens[0])
}

async function pickDownload(
  query: string,
  provider: string,
  candidates: ImageCandidate[],
  byUrl: Map<string, ImageAsset>,
  signal: AbortSignal,
  taken: Set<string> = new Set(),
): Promise<ImageAsset | null> {
  signal.throwIfAborted()
  if (!candidates.length) return null
  console.log(`[images] provider: ${provider}`)

  for (const cand of candidates.slice(0, DOWNLOAD_TRIES)) {
    signal.throwIfAborted()
    const reused = byUrl.get(cand.url)
    if (reused) {
      console.log(`[images] selected: ${cand.title || cand.url}`)
      console.log(`[images] downloaded: ${reused.path} (reused)`)
      return { ...reused, query }
    }
    taken.add(cand.url)
    const got = await downloadImage(cand.url, signal)
    signal.throwIfAborted()
    if (!got) continue
    const file = safeFilename(query, cand.url, got.ext)
    const path = `${IMAGE_DIR}/${file}`
    const asset: ImageAsset = {
      query,
      file,
      path,
      publicPath: `${IMAGE_PUBLIC}/${file}`,
      bytes: got.bytes,
      mime: got.mime,
      source: cand.url,
      sourcePage: cand.sourcePage,
      creator: cand.creator,
      creatorUrl: cand.creatorUrl,
      license: cand.license,
      licenseVersion: cand.licenseVersion,
      licenseUrl: cand.licenseUrl,
    }
    console.log(`[images] selected: ${cand.title || cand.url}`)
    console.log(`[images] downloaded: ${path}`)
    if (cand.license) {
      console.log(
        `[images] license: ${[cand.license, cand.licenseVersion].filter(Boolean).join(' ')}`,
      )
    }
    return asset
  }
  return null
}

export async function downloadImage(
  url: string,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; mime: string; ext: string } | null> {
  if (!isSafeImageUrl(url)) return null
  try {
    signal?.throwIfAborted()
    const res = await fetchSafe(url, {
      signal,
      headers: {
        Accept: 'image/*,application/octet-stream;q=0.9',
        'User-Agent': IMAGE_UA,
      },
    })
    if (!res.ok) return null
    const ct = res.headers.get('content-type') || ''
    const length = Number(res.headers.get('content-length') || 0)
    if (length && (length < MIN_BYTES || length > MAX_BYTES)) return null
    const bytes = new Uint8Array(await res.arrayBuffer())
    const ok = validateImageBytes(bytes, ct)
    return ok ? { bytes, ...ok } : null
  } catch {
    return null
  }
}

export async function fetchSafe(
  url: string,
  init: RequestInit = {},
  hops = 0,
): Promise<Response> {
  if (hops > MAX_REDIRECTS) throw new Error('too many redirects')
  if (!isSafeImageUrl(url)) throw new Error('blocked url')
  init.signal?.throwIfAborted()
  const res = await fetch(url, {
    ...init,
    redirect: 'manual',
    signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    headers: {
      'User-Agent': IMAGE_UA,
      ...(init.headers || {}),
    },
  })
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get('location')
    if (!loc) throw new Error('redirect without location')
    const next = new URL(loc, url).toString()
    return fetchSafe(next, init, hops + 1)
  }
  return res
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer
}

export function scoreCandidate(c: ImageCandidate, words: string[]): number {
  const titleToks = textTokens(c.title || '')
  const tagToks = (c.tags || []).map((t) => textTokens(t))
  const descToks = textTokens(c.description || '')
  const covered = new Set<string>()
  let titleHit = false
  let tagHit = false
  let descHit = false
  let score = 0

  for (const word of words) {
    if (exactIn(titleToks, word)) {
      score += 16
      titleHit = true
      covered.add(word)
    } else if (weakIn(titleToks, word)) {
      score += 4
      titleHit = true
      covered.add(word)
    }

    let exactTags = 0
    let weakTags = 0
    for (const tag of tagToks) {
      if (exactIn(tag, word)) exactTags += 1
      else if (weakIn(tag, word)) weakTags += 1
    }
    if (exactTags) {
      score += 14 + Math.min(exactTags - 1, 3) * 5
      tagHit = true
      covered.add(word)
    } else if (weakTags) {
      score += 4
      tagHit = true
      covered.add(word)
    }

    if (exactIn(descToks, word)) {
      score += 5
      descHit = true
      covered.add(word)
    } else if (weakIn(descToks, word)) {
      score += 2
      descHit = true
      covered.add(word)
    }
  }

  score += covered.size * 10
  if (covered.size >= 2) score += (covered.size - 1) * 6

  const fm = c.fieldsMatched || []
  if (titleHit && fm.includes('title')) score += 2
  if (tagHit && fm.includes('tags')) score += 2
  if (descHit && fm.includes('description')) score += 1

  const w = c.width || 0
  const h = c.height || 0
  const min = Math.min(w, h)
  const max = Math.max(w, h)
  if (min >= 1200) score += 24
  else if (min >= 800) score += 18
  else if (min >= 400) score += 8
  else if (max > 0 && max < 400) score -= 20
  if (w * h >= 1_000_000) score += 6
  if (c.license) score += 5
  if (c.licenseUrl) score += 2
  if (c.creator) score += 1
  if (c.filesize && c.filesize > 0 && c.filesize < 20_000) score -= 10
  return score
}

function textTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1)
}

function exactIn(tokens: string[], word: string): boolean {
  return tokens.includes(word)
}

function weakIn(tokens: string[], word: string): boolean {
  if (word.length < 5) return false
  return tokens.some(
    (t) => t !== word && t.length >= 5 && (t.startsWith(word) || word.startsWith(t)),
  )
}

function queryWords(query: string): string[] {
  const stop = new Set([
    'a',
    'an',
    'the',
    'of',
    'and',
    'or',
    'for',
    'to',
    'in',
    'on',
    'photo',
    'photograph',
    'image',
    'picture',
    'real',
    'product',
  ])
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !stop.has(w))
}

export function sniffImage(bytes: Uint8Array): { mime: string; ext: string } | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' }
  }
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { mime: 'image/png', ext: 'png' }
  }
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return { mime: 'image/gif', ext: 'gif' }
  }
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: 'webp' }
  }
  return null
}

function looksLikeHtml(bytes: Uint8Array): boolean {
  const head = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes.subarray(0, 80))
    .trimStart()
    .toLowerCase()
  return (
    head.startsWith('<!doctype') ||
    head.startsWith('<html') ||
    head.startsWith('<head') ||
    head.startsWith('<?xml')
  )
}

function extForMime(mime: string): string | null {
  if (mime === 'image/jpeg' || mime === 'image/jpg') return 'jpg'
  if (mime === 'image/png') return 'png'
  if (mime === 'image/webp') return 'webp'
  if (mime === 'image/gif') return 'gif'
  return null
}

function safeFilename(query: string, url: string, ext: string): string {
  const base =
    query
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'image'
  const hash = createHash('sha1').update(url).digest('hex').slice(0, 8)
  const e = ext.replace(/[^a-z0-9]/g, '') || 'jpg'
  return `${base}-${hash}.${e}`
}

function uniqueAssets(assets: ImageAsset[]): ImageAsset[] {
  const seen = new Set<string>()
  const out: ImageAsset[] = []
  for (const a of assets) {
    if (seen.has(a.path)) continue
    seen.add(a.path)
    out.push(a)
  }
  return out
}
