/**
 * Deterministic repair for icons that the sandbox's lucide-react does not export.
 *
 * lucide-react 1.x removed every brand icon (Instagram, Twitter, Facebook, Linkedin, Github…),
 * but models still import them for footers and social links. The compiler reports exactly which
 * names are missing, so no model call is needed: brand names move to a real supporting module of
 * SVG brand marks, and a misspelt icon takes the compiler's own suggestion.
 */
import {
  siBehance, siBluesky, siCodesandbox, siDiscord, siDribbble, siFacebook, siFigma, siFramer, siGithub, siGitlab,
  siGooglechrome, siInstagram, siMastodon, siMedium, siPinterest, siReddit, siSnapchat, siSpotify, siTelegram,
  siThreads, siTiktok, siTrello, siTwitch, siWhatsapp, siX, siYoutube,
} from 'simple-icons'
import type { WrittenFile } from './fragment-files'

type Brand = { title: string; path?: string; letters?: string }

/** Keys are lucide-style names, lower-cased, without the `Lucide` prefix or `Icon` suffix. */
const BRANDS: Record<string, Brand> = {
  instagram: siInstagram, twitter: { title: 'X (Twitter)', path: siX.path }, facebook: siFacebook, github: siGithub,
  youtube: siYoutube, twitch: siTwitch, dribbble: siDribbble, figma: siFigma, gitlab: siGitlab,
  chrome: { title: 'Chrome', path: siGooglechrome.path }, codesandbox: siCodesandbox, framer: siFramer, trello: siTrello,
  tiktok: siTiktok, pinterest: siPinterest, discord: siDiscord, whatsapp: siWhatsapp, telegram: siTelegram,
  spotify: siSpotify, threads: siThreads, bluesky: siBluesky, mastodon: siMastodon, snapchat: siSnapchat,
  reddit: siReddit, medium: siMedium, behance: siBehance,
  // No licensed mark available: an honest monogram badge instead of a wrong icon.
  linkedin: { title: 'LinkedIn', letters: 'in' }, slack: { title: 'Slack', letters: 'S' },
  codepen: { title: 'CodePen', letters: 'CP' }, pocket: { title: 'Pocket', letters: 'P' },
}

const MODULE_MARKER = '// evo-brand-icons:'
const IDENT = /^[A-Za-z_$][\w$]*$/

export type MissingIcon = { file: string; name: string; suggestion?: string }

const brandFor = (name: string): Brand | undefined =>
  BRANDS[name.replace(/^Lucide(?=[A-Z])/, '').replace(/Icon$/, '').toLowerCase()]

/** Compiler diagnostics for lucide-react imports that do not exist in the installed version. */
export function missingLucideIcons(output: string): MissingIcon[] {
  const found: MissingIcon[] = []
  const pattern = /^\s*(?:\.\/)?(.+?\.(?:tsx|ts|jsx|js))(?::\d+:\d+:|\(\d+,\d+\):)\s*error TS(?:2305|2724):.*?['"]+lucide-react['"]+ has no exported member (?:named )?'([^']+)'\.(?: Did you mean '([^']+)'\?)?/gm
  for (const match of (output || '').matchAll(pattern)) {
    const [, file, name, suggestion] = match
    if (!IDENT.test(name) || found.some((row) => row.file === file && row.name === name)) continue
    found.push({ file, name, ...(suggestion && IDENT.test(suggestion) ? { suggestion } : {}) })
  }
  return found
}

function relativeImport(fromFile: string, target: string): string {
  const from = fromFile.split('/').slice(0, -1)
  const to = target.replace(/\.tsx$/, '').split('/')
  let shared = 0
  while (shared < from.length && shared < to.length - 1 && from[shared] === to[shared]) shared++
  const up = from.length - shared
  return `${up ? '../'.repeat(up) : './'}${to.slice(shared).join('/')}`
}

function brandModule(names: string[]): string {
  const sorted = [...new Set(names)].sort()
  const lines = sorted.map((name) => {
    const brand = brandFor(name)!
    return brand.path
      ? `export const ${name} = mark(${JSON.stringify(brand.title)}, ${JSON.stringify(brand.path)})`
      : `export const ${name} = monogram(${JSON.stringify(brand.title)}, ${JSON.stringify(brand.letters)})`
  })
  return `${MODULE_MARKER} ${sorted.join(', ')}
// Brand marks for social links. lucide-react 1.x no longer ships brand icons, so these
// components accept the same size / color / className props and render the marks directly.
import type { SVGProps } from 'react'

type BrandIconProps = SVGProps<SVGSVGElement> & { size?: number | string; absoluteStrokeWidth?: boolean }

function frame(title: string, { size = 24, strokeWidth: _strokeWidth, absoluteStrokeWidth: _absolute, ...props }: BrandIconProps) {
  return { xmlns: 'http://www.w3.org/2000/svg', width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true, 'data-brand': title, ...props }
}

function mark(title: string, path: string) {
  return function BrandIcon({ color = 'currentColor', fill, ...props }: BrandIconProps) {
    return (
      <svg {...frame(title, props)} fill={fill && fill !== 'none' ? fill : color}>
        <path d={path} />
      </svg>
    )
  }
}

function monogram(title: string, letters: string) {
  return function BrandIcon({ color = 'currentColor', fill: _fill, ...props }: BrandIconProps) {
    return (
      <svg {...frame(title, props)} fill="none">
        <rect x="2.5" y="2.5" width="19" height="19" rx="4.5" stroke={color} strokeWidth="1.5" />
        <text x="12" y="16" textAnchor="middle" fontSize={letters.length > 1 ? 9.5 : 11} fontWeight="700" fontFamily="system-ui, sans-serif" fill={color}>{letters}</text>
      </svg>
    )
  }
}

${lines.join('\n')}
`
}

type Specifier = { imported: string; local: string; raw: string }

function parseSpecifiers(clause: string): Specifier[] {
  return clause.split(',').map((part) => part.trim()).filter(Boolean).map((raw) => {
    const [imported, local] = raw.replace(/^type\s+/, '').split(/\s+as\s+/).map((s) => s.trim())
    return { imported, local: local || imported, raw }
  })
}

/**
 * Rewrites lucide-react imports the compiler rejected. Returns null when nothing can be fixed
 * mechanically (unknown icon without a suggestion): the model repair handles those.
 */
export function repairMissingIcons(files: WrittenFile[], output: string): { files: WrittenFile[]; names: string[] } | null {
  const missing = missingLucideIcons(output)
  if (!missing.length) return null
  const existing = files.find((file) => file.file_content.startsWith(MODULE_MARKER))
  const modulePath = existing?.file_path
    || ['components/BrandIcons.tsx', 'components/EvoBrandIcons.tsx', 'components/EvoStackBrandIcons.tsx'].find((path) => !files.some((file) => file.file_path.toLowerCase() === path.toLowerCase()))
  if (!modulePath) return null
  const brandNames = new Set(existing ? existing.file_content.split('\n')[0].slice(MODULE_MARKER.length).split(',').map((s) => s.trim()).filter((name) => IDENT.test(name) && brandFor(name)) : [])
  const fixed: string[] = []
  const next = files.map((file) => {
    const rows = missing.filter((row) => row.file === file.file_path || row.file.endsWith(`/${file.file_path}`))
    if (!rows.length) return file
    let brandImports: string[] = []
    const content = file.file_content.replace(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*(['"])lucide-react\3\s*;?/g, (statement, typeOnly: string | undefined, clause: string, quote: string) => {
      if (typeOnly) return statement
      const kept: string[] = []
      for (const spec of parseSpecifiers(clause)) {
        const row = rows.find((r) => r.name === spec.imported)
        if (!row) { kept.push(spec.raw); continue }
        if (brandFor(spec.imported)) {
          brandNames.add(spec.imported)
          brandImports.push(spec.local === spec.imported ? spec.imported : `${spec.imported} as ${spec.local}`)
          fixed.push(spec.imported)
        } else if (row.suggestion && row.suggestion !== spec.imported) {
          kept.push(`${row.suggestion} as ${spec.local}`)
          fixed.push(spec.imported)
        } else kept.push(spec.raw)
      }
      const lines = [
        ...(kept.length ? [`import { ${[...new Set(kept)].join(', ')} } from ${quote}lucide-react${quote};`] : []),
        ...(brandImports.length ? [`import { ${[...new Set(brandImports)].join(', ')} } from ${quote}${relativeImport(file.file_path, modulePath)}${quote};`] : []),
      ]
      brandImports = []
      return lines.join('\n')
    })
    return content === file.file_content ? file : { ...file, file_content: content }
  })
  if (!fixed.length) return null
  const moduleFile = { file_path: modulePath, file_content: brandModule([...brandNames]) }
  const withModule = !brandNames.size ? next
    : existing ? next.map((file) => (file.file_path === modulePath ? moduleFile : file))
      : [...next, moduleFile]
  return { files: withModule, names: [...new Set(fixed)] }
}
