/**
 * Photo queries kept in data: { image: 'ceramic bowl' } drawn with src={`evo-image://${product.image}`}.
 *
 * The photo step replaces literal evo-image:// references in the source, so a reference that only exists
 * at runtime had nothing to search for and its <img> was removed: whole catalogues had no photos. This
 * lists the queries found in the project's own data in one generated file, where they are literal
 * references, and looks them up at runtime. No model is involved.
 */
import { IMAGE_SCHEME } from './images-shared'

type SourceFile = { file_path: string; file_content: string }

const MAP_PATH = 'lib/photo-for.ts'
const SCRIPT = /\.(tsx|jsx|ts|js)$/
const MAX_PHOTOS = 60
/** `photo`, `home.photos[0]`, `item?.image` */
const PATH = String.raw`[A-Za-z_$][\w$]*(?:(?:\?\.|!?\.)[A-Za-z_$][\w$]*|(?:\?\.)?\[[^\]\r\n]{1,60}\])*!?`
const IN_TEMPLATE = new RegExp(String.raw`evo-image://\$\{\s*(${PATH})\s*\}(?=[^\w\s-]|$)`, 'g')
const JOINED = new RegExp(String.raw`(['"\x60])evo-image://\1\s*\+\s*(${PATH})`, 'g')
const LOOKUP = new RegExp(String.raw`\bphotoFor\(\s*(${PATH})\s*\)`, 'g')
const STRING = /"((?:[^"\\\r\n]|\\.)*)"|'((?:[^'\\\r\n]|\\.)*)'|`([^`$\\]*)`/g
const isMap = (path: string) => /^(?:\.\/)?lib\/photo-for\.tsx?$/.test(path.replace(/\\/g, '/'))

const strings = (source: string) => [...source.matchAll(STRING)].map((m) => (m[1] ?? m[2] ?? m[3]).replace(/\\(.)/g, '$1').trim())
/** Plain words, not an address, a path or a class list. */
const isQuery = (value: string) => value.length >= 3 && value.length <= 120 && /^[^/:\\<>{}[\]#]+$/.test(value) && /\p{L}{3}/u.test(value)

/** `home.photos[active]` → photos */
const lastName = (path: string) => path.replace(/\[[^\]]*\]|!/g, '').split(/\?\.|\./).filter(Boolean).at(-1) ?? ''

/** Every literal the project keeps under this name, following a prop back to the data it is given. */
function valuesOf(name: string, sources: string[], depth = 0): string[] {
  const found: string[] = []
  const passed = new Set<string>()
  const key = name.replace(/\$/g, '\\$')
  for (const src of sources) {
    for (const m of src.matchAll(new RegExp(String.raw`(?<![\w$.])["']?${key}["']?\s*(?::|=(?![=>]))\s*(?:\{\s*)?(["'\x60\[])`, 'g'))) {
      const start = m.index + m[0].length - 1
      if (m[1] === '[') {
        const end = src.indexOf(']', start)
        if (end > 0) found.push(...strings(src.slice(start, end)))
      } else {
        const text = strings(src.slice(start, start + 160))[0]
        if (text) found.push(text)
      }
    }
    // const photos: string[] = [ … ]
    for (const m of src.matchAll(new RegExp(String.raw`\b(?:const|let)\s+${key}\s*:[^=\r\n]*=\s*\[([^\]]*)\]`, 'g'))) found.push(...strings(m[1]))
    // <Photo query={home.image} />, or home.photos.map((photo) => …)
    for (const m of src.matchAll(new RegExp(String.raw`(?<![\w$.])${key}\s*=\s*\{\s*(${PATH})\s*\}`, 'g'))) passed.add(lastName(m[1]))
    for (const m of src.matchAll(new RegExp(String.raw`(${PATH})\.map\(\s*\(?\s*${key}\b`, 'g'))) passed.add(lastName(m[1]))
  }
  passed.delete(name)
  if (depth < 3) for (const from of passed) found.push(...valuesOf(from, sources, depth + 1))
  return found.filter(isQuery)
}

function importPath(from: string) {
  const depth = from.replace(/\\/g, '/').replace(/^\.\//, '').split('/').length - 1
  return `${depth ? '../'.repeat(depth) : './'}lib/photo-for`
}

function render(entries: [string, string][]) {
  return `/** Photo search words used in this project's data, and the photo found for each. */
const photos: Record<string, string> = {
${entries.map(([query, photo]) => `  ${JSON.stringify(query)}: ${JSON.stringify(photo)},`).join('\n')}
};

export function photoFor(query?: string): string {
  return photos[query ?? ''] || Object.values(photos).find(Boolean) || '';
}
`
}

export function withPhotoMap<T extends SourceFile>(files: T[]): (T | SourceFile)[] {
  if (!files.some((file) => SCRIPT.test(file.file_path) && (file.file_content.includes(IMAGE_SCHEME) || file.file_content.includes('photoFor(')))) return files
  const current = files.find((file) => isMap(file.file_path))
  const own = files.filter((file) => !isMap(file.file_path) && SCRIPT.test(file.file_path))
  const sources = own.map((file) => file.file_content)
  const names = new Set<string>()
  for (const src of sources) {
    for (const m of src.matchAll(IN_TEMPLATE)) names.add(lastName(m[1]))
    for (const m of src.matchAll(JOINED)) names.add(lastName(m[2]))
    if (current) for (const m of src.matchAll(LOOKUP)) names.add(lastName(m[1]))
  }
  const queries = [...new Set([...names].flatMap((name) => valuesOf(name, sources)))].slice(0, MAX_PHOTOS)
  const saved = new Map([...(current?.file_content ?? '').matchAll(/^\s*("(?:[^"\\]|\\.)*"|'[^'\\]*'|[A-Za-z_]\w*):\s*(?:"([^"\\]*)"|'([^'\\]*)'),?$/gm)]
    .map((m) => [/^"/.test(m[1]) ? JSON.parse(m[1]) as string : m[1].replace(/^'|'$/g, ''), m[2] ?? m[3]]))
  if (!queries.length) return files // nothing to look up: the reference keeps its old handling

  const entries = queries.map((query): [string, string] => [query, saved.get(query) || `${IMAGE_SCHEME}${query.replace(/["'`()$]/g, ' ').replace(/\s+/g, ' ').trim()}`])
  const map: SourceFile = { file_path: MAP_PATH, file_content: render(entries) }
  const unchanged = current && entries.every(([query]) => saved.has(query))

  const next = files.map((file) => {
    if (isMap(file.file_path)) return unchanged ? file : { ...file, file_content: map.file_content }
    if (!SCRIPT.test(file.file_path)) return file
    let code = file.file_content
      .replace(JOINED, 'photoFor($2)')
      .replace(new RegExp(String.raw`\x60evo-image://\$\{\s*(${PATH})\s*\}\x60`, 'g'), 'photoFor($1)')
      .replace(IN_TEMPLATE, '${photoFor($1)}')
    if (code === file.file_content) return file
    if (!/import\s*\{[^}]*\bphotoFor\b/.test(code)) {
      const directive = /^\s*(?:['"]use client['"];?\s*\n)?/.exec(code)?.[0] ?? ''
      code = `${directive}import { photoFor } from '${importPath(file.file_path)}';\n${code.slice(directive.length)}`
    }
    return { ...file, file_content: code }
  })
  return current ? next : [...next, map]
}
