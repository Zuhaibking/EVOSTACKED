/**
 * Client-safe (no sanitizers, no Node APIs): used by the workspace page when an edit returns.
 *
 * An edit must return the whole project, but models sometimes leave unchanged files out or
 * send them back blank. Blank files get their previous source back.
 * Supporting files of the previous version that the edited source still imports (directly or
 * through another carried file) are kept; files nothing imports any more stay dropped.
 */
import { fragmentSourceFiles, type FragmentFile } from './schema'

type SourceFragment = { file_path?: string; code?: unknown; files?: unknown }

/** Template modules the sandbox already has; they are never part of generated source. */
const TEMPLATE_KEEP = /^(components\/ui(?:\/|$)|lib\/utils(?:\.|$)|hooks\/)/
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\1/g

const posix = (path: string) => path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/{2,}/g, '/')
const stripExt = (path: string) => path.replace(/\.(tsx|ts|jsx|js|mjs|cjs|css|json)$/, '')

/** Project-relative path a local import points at, or null for packages and template modules. */
function resolveLocal(fromFile: string, spec: string): string | null {
  const alias = spec.startsWith('@/') || spec.startsWith('~/')
  if (!alias && !spec.startsWith('.')) return null
  const parts = alias ? spec.slice(2).split('/') : [...posix(fromFile).split('/').slice(0, -1), ...spec.split('/')]
  const out: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  const resolved = out.join('/')
  return !resolved || TEMPLATE_KEEP.test(resolved) ? null : resolved
}

export function withCarriedFiles<T extends SourceFragment>(returned: T, previous: SourceFragment | null | undefined): T {
  if (!previous || !Array.isArray(returned.files) || typeof returned.code !== 'string') return returned
  const base = fragmentSourceFiles(previous).map((file) => ({ ...file, file_path: posix(file.file_path) }))
  const filled = (path: string | undefined, source: string) =>
    source.trim() ? source : base.find((file) => file.file_path === posix(path ?? ''))?.file_content ?? source
  const files = returned.files as FragmentFile[]
  const blank = !returned.code.trim() || files.some((file) => !file.file_content.trim())
  const edited = !blank ? { ...returned, files } : {
    ...returned,
    code: filled(returned.file_path, returned.code),
    files: files.map((file) => ({ ...file, file_content: filled(file.file_path, file.file_content) })),
  }
  const have = fragmentSourceFiles(edited).map((file) => ({ ...file, file_path: posix(file.file_path) }))
  const present = (want: string) => (file: FragmentFile) => {
    const got = stripExt(file.file_path)
    return got === want || got === `${want}/index`
  }
  const carried: FragmentFile[] = []
  // `have` grows while it is walked, so imports of carried files are followed too.
  for (let i = 0; i < have.length; i++) {
    for (const match of have[i].file_content.matchAll(IMPORT)) {
      const resolved = resolveLocal(have[i].file_path, match[2])
      if (!resolved) continue
      const want = stripExt(resolved)
      if (have.some(present(want))) continue
      const kept = base.find(present(want))
      if (!kept) continue
      have.push(kept)
      carried.push(kept)
    }
  }
  return carried.length ? { ...edited, files: [...edited.files, ...carried] } : blank ? edited : returned
}
