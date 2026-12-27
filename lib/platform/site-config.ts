/** What a generated website needs to reach its own project backend. Browser-safe: schema only, never records. */
import { websiteMaySet, type PlatformMeta } from './types'

export function platformConfig(meta: PlatformMeta, apiBase: string) {
  return {
    projectId: meta.projectId,
    apiBase,
    appName: meta.appName,
    aliases: meta.blueprint.formAliases ?? {},
    collections: meta.blueprint.collections
      .filter((c) => c.publicCreate || c.publicRead)
      .map((c) => ({
        key: c.key,
        label: c.label,
        singular: c.singular,
        publicCreate: c.publicCreate,
        publicRead: c.publicRead,
        fields: c.fields.map((f) => ({ key: f.key, label: f.label, type: f.type, options: f.options, publicWritable: websiteMaySet(c, f), required: f.required })),
      })),
  }
}

/** Origin the browser used to reach EvoStack (proxy-aware), so the sandboxed site can call back. */
export function requestOrigin(req: Request): string {
  const url = new URL(req.url)
  const first = (value: string | null) => (value || '').split(',')[0].trim()
  const proto = first(req.headers.get('x-forwarded-proto')) || url.protocol.replace(/:$/, '')
  const host = first(req.headers.get('x-forwarded-host')) || first(req.headers.get('host')) || url.host
  if (!/^https?$/.test(proto) || !/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host)) return url.origin
  return `${proto}://${host}`
}
