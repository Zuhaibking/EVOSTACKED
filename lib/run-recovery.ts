/**
 * Last resort for a run that neither the browser nor the server has any more: read its designs back from
 * the preview sandboxes. They are paused rather than deleted, and tagged with their owner and project.
 * No model is involved and no sandbox is changed.
 */
import { NotFoundError, Sandbox, type SandboxInfo } from 'e2b'
import { isFormHelper } from './form-helper'
import { IMAGE_DIR, IMAGE_PUBLIC } from './images-shared'
import { INSPECT_BRIDGE_FILENAME } from './inspect-bridge'
import { fragmentSchema, type FragmentSchema } from './schema'
import { VARIANTS, type VariantId } from './tournament'

const TEMPLATE = 'nextjs-developer'
const HOUR = 3600
type SourceFile = { file_path: string; file_content: string }
type Copy = { fragment: FragmentSchema; writtenAt: number }

/** `unreadable` designs have a preview that did not answer now: they are not lost, only not here yet. */
export type RecoveredRun = { found: Partial<Record<VariantId, FragmentSchema>>; unreadable: VariantId[] }

/** The newest saved copy of each design of this run, including edits made to it afterwards. */
export async function recoverRun(ownerID: string, projectID: string, runID: string): Promise<RecoveredRun> {
  const paginator = Sandbox.list({ query: { metadata: { userID: ownerID, projectID }, state: ['running', 'paused'] }, limit: 100, requestTimeoutMs: 15_000 })
  const boxes: SandboxInfo[] = []
  while (paginator.hasNext) boxes.push(...await paginator.nextItems())
  const { found, unreadable }: RecoveredRun = { found: {}, unreadable: [] }
  await Promise.all(VARIANTS.map(async ({ id, label }) => {
    // Edited versions carry no run ID. They only count next to an original of this run.
    const mine = boxes.filter((box) => box.metadata.template === TEMPLATE && box.metadata.candidateID === id && (!box.metadata.runID || box.metadata.runID === runID))
    if (!mine.some((box) => box.metadata.runID === runID)) return
    mine.sort((a, b) => Number(Boolean(b.metadata.runID)) - Number(Boolean(a.metadata.runID)))
    let failed = false
    const copies = await Promise.all(mine.slice(0, 12).map((box) => readCopy(box.sandboxId, label).catch((error) => {
      console.warn(`[recovery] ${id}: a saved preview could not be read:`, error instanceof Error ? error.name : 'error')
      if (!(error instanceof NotFoundError)) failed = true
      return null
    })))
    const newest = copies.filter((copy): copy is Copy => copy !== null).sort((a, b) => b.writtenAt - a.writtenAt)[0]
    if (newest) found[id] = newest.fragment
    else if (failed) unreadable.push(id)
  }))
  return { found, unreadable }
}

async function readCopy(sandboxId: string, label: string): Promise<Copy | null> {
  const sbx = await Sandbox.connect(sandboxId, { timeoutMs: 120_000, requestTimeoutMs: 30_000 })
  const listed = await sbx.commands.run(
    "find . \\( -name node_modules -o -name '.?*' -o -path ./public -o -path ./plugins \\) -prune -o -type f -size -300k -printf '%T@ %p\\n'",
    { timeoutMs: 15_000 },
  )
  const files = listed.stdout.split('\n').flatMap((line) => {
    const match = /^([\d.]+) \.\/(.+)$/.exec(line)
    return match ? [{ time: Number(match[1]), path: match[2] }] : []
  })
  // The template was built long before any project was written into it.
  const templateTime = files.find((file) => file.path === 'next.config.mjs')?.time
  if (!templateTime) return null
  const own = files.filter((file) => file.time > templateTime + HOUR && /\.(?:tsx?|jsx?|css|json|md)$/.test(file.path) &&
    !/^(?:package(?:-lock)?\.json|next-env\.d\.ts)$/.test(file.path) && !isFormHelper(file.path))
  const photos = await sbx.files.read(`${IMAGE_DIR}/manifest.json`).then((text) => JSON.parse(text), () => []) as { file?: unknown; query?: unknown }[]
  const source = (await Promise.all(own.map(async (file): Promise<SourceFile> => {
    let content = await sbx.files.read(file.path)
    // Photos belong to one sandbox: go back to the words they were searched with.
    for (const photo of Array.isArray(photos) ? photos : []) {
      if (typeof photo.file === 'string' && typeof photo.query === 'string') content = content.split(`${IMAGE_PUBLIC}/${photo.file}`).join(`evo-image://${photo.query}`)
    }
    return { file_path: file.path, file_content: content }
  }))).filter((file) => file.file_content.trim() && !(file.file_path === 'pages/_document.tsx' && file.file_content.includes(INSPECT_BRIDGE_FILENAME)))
  const entry = ['pages/index.tsx', 'app/page.tsx'].map((path) => source.find((file) => file.file_path === path)).find(Boolean)
  if (!entry) return null
  const title = source.map((file) => /<title>\s*([^<{]+?)\s*<\/title>/.exec(file.file_content)?.[1]).find(Boolean)
  const fragment = fragmentSchema.safeParse({
    commentary: 'Restored from its saved preview.', template: TEMPLATE, title: title?.split(/\s+[|·—–-]\s+/)[0].slice(0, 60) || label, description: '',
    additional_dependencies: [], has_additional_dependencies: false, install_dependencies_command: '', port: 3000,
    file_path: entry.file_path, code: entry.file_content, files: source.filter((file) => file !== entry),
  })
  return fragment.success ? { fragment: fragment.data, writtenAt: Math.max(...own.map((file) => file.time)) } : null
}
