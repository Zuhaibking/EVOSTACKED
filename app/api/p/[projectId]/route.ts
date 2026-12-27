import { countRecords, countSamples, getSettings } from '@/lib/platform/db'
import { errorResponse, json, requireOwner } from './_lib/http'

export const runtime = 'nodejs'

type Ctx = { params: Promise<{ projectId: string }> }

/** GET /api/p/{id} (owner) → { meta, counts, samples } · 404 { error: 'not_provisioned' } */
export async function GET(req: Request, { params }: Ctx) {
  const { projectId } = await params
  try {
    const a = await requireOwner(req, projectId)
    if (a instanceof Response) return a
    // The stored blueprint keeps its original settings; the dashboard needs the current ones (currency…).
    const meta = { ...a.meta, blueprint: { ...a.meta.blueprint, settings: getSettings(projectId) } }
    return json({ meta, counts: countRecords(projectId), samples: countSamples(projectId) })
  } catch (e) {
    return errorResponse(e)
  }
}
