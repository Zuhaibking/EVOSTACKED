import { sampleRows } from '@/lib/platform/blueprint'
import { countSamples, createRecord, getRecord, loadSamples, removeSamples, withSamples } from '@/lib/platform/db'
import type { Collection } from '@/lib/platform/types'
import { describeErrors, validateRecord } from '@/lib/platform/validate'
import { runWorkflows } from '@/lib/platform/workflows'
import { errorResponse, json, readBody, requireOwner } from '../_lib/http'

export const runtime = 'nodejs'

type Ctx = { params: Promise<{ projectId: string }> }

const pad = (n: number) => String(n).padStart(2, '0')
const day = (offset: number) => {
  const d = new Date(Date.now() + offset * 86_400_000)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** One plainly labelled test entry. It never names a real product or service, so no stock changes. */
function testValues(c: Collection): Record<string, unknown> {
  const data: Record<string, unknown> = {}
  for (const f of c.fields) {
    if (!f.publicWritable && !f.required) continue
    if (f.type === 'email') data[f.key] = 'test@example.com'
    else if (f.type === 'phone') data[f.key] = '+1 555 0100'
    else if (f.type === 'number' || f.type === 'money') data[f.key] = 1
    else if (f.type === 'date') data[f.key] = day(1)
    else if (f.type === 'datetime') data[f.key] = new Date(`${day(1)}T19:00`).toISOString()
    else if (f.type === 'enum') data[f.key] = f.options[0]
    else if (f.type === 'boolean') data[f.key] = false
    else if (f.type === 'url') data[f.key] = 'https://example.com'
    else if (f.type === 'text') data[f.key] = /name|customer|guest|contact/.test(f.key) ? 'Test customer' : 'Test'
    else if (f.type === 'longtext') data[f.key] = 'Test submission from the Control Center'
  }
  return data
}

/**
 * POST /api/p/{id}/sample (owner)
 *   {}                     → loads demo records, all marked as samples → { added, samples }
 *   { test: collection }   → sends one test entry through the real website path → { record, samples }
 */
export async function POST(req: Request, { params }: Ctx) {
  const { projectId } = await params
  try {
    const a = await requireOwner(req, projectId)
    if (a instanceof Response) return a
    const r = await readBody(req, 4096)
    if (r instanceof Response) return r
    const test = (r.body as { test?: unknown } | null)?.test
    if (test === undefined) {
      const added = loadSamples(projectId, sampleRows(a.meta.blueprint))
      return json({ added, samples: countSamples(projectId) }, { status: 201 })
    }
    const c = a.meta.blueprint.collections.find((x) => x.key === test && x.publicCreate)
    if (!c) return json({ error: 'unknown_collection', message: 'The website cannot submit to this collection.' }, { status: 404 })
    const v = validateRecord(c, testValues(c), { mode: 'create', public: true })
    if (!v.ok) return json({ error: 'validation_failed', message: describeErrors(c, v.errors), errors: v.errors }, { status: 400 })
    const record = withSamples(projectId, () => {
      const created = createRecord(projectId, c.key, v.data, 'website')
      runWorkflows(projectId, { kind: 'created', collection: c.key, record: created, source: 'website' })
      return getRecord(projectId, c.key, created.id) ?? created
    })
    return json({ record, samples: countSamples(projectId) }, { status: 201 })
  } catch (e) {
    return errorResponse(e)
  }
}

/** DELETE /api/p/{id}/sample (owner) → removes only records marked as samples → { removed } */
export async function DELETE(req: Request, { params }: Ctx) {
  const { projectId } = await params
  try {
    const a = await requireOwner(req, projectId)
    if (a instanceof Response) return a
    return json({ removed: removeSamples(projectId) })
  } catch (e) {
    return errorResponse(e)
  }
}
