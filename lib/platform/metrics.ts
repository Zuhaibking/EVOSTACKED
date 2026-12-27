/**
 * Blueprint metrics + charts computed straight from the project's SQLite tables.
 * - metrics: count / sum / avg with an optional `{field, equals}` filter
 *   (count + format "percent" → share of rows matching the filter)
 * - revenue: money only counts once it was earned. Unless the metric has its own filter, revenue uses
 *   paid records, or completed ones when the collection does not track payments (see earned()).
 * - charts: timeseries = last 14 days by created_at (count or sum); breakdown = group by an enum field
 */
import { dbFor, getMeta, quoteIdent } from './db'
import type { Chart, ChartSeries, Collection, Field, Metric, MetricValue, MetricsResponse } from './types'

const DAYS = 14
const NUMERIC = new Set(['number', 'money'])
type Db = NonNullable<ReturnType<typeof dbFor>>

function round(n: number) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

function fieldOf(c: Collection | undefined, key: string | null | undefined): Field | undefined {
  return c && key ? c.fields.find((f) => f.key === key) : undefined
}

/** WHERE clause for a metric filter; boolean / numeric / case-insensitive text compare. */
function filterSql(c: Collection, filter: Metric['filter']): { sql: string; params: (string | number)[] } | null {
  if (!filter) return null
  const f = fieldOf(c, filter.field)
  if (!f) return null
  const col = quoteIdent(f.key)
  const raw = String(filter.equals ?? '').trim()
  if (f.type === 'boolean') return { sql: `COALESCE(${col}, 0) = ?`, params: [/^(true|yes|1|on)$/i.test(raw) ? 1 : 0] }
  if (NUMERIC.has(f.type) && Number.isFinite(Number(raw)) && raw !== '') return { sql: `${col} = ?`, params: [Number(raw)] }
  return { sql: `lower(${col}) = lower(?)`, params: [raw] }
}

type Where = { sql: string; params: (string | number)[]; basis?: string; field?: string } | null
const REVENUE = /revenue|sales|income|earning|turnover|takings|collected|order value|ticket|\bgmv\b/i
const EARNED = /^(paid|captured|succeeded|settled|completed?|fulfilled|delivered|shipped|closed_won|won)$/i
const VOID = /cancel|refund|fail|void|declin|reject|no_?show|expired|draft|lost/i
const words = (s: string) => s.replace(/_/g, ' ').toLowerCase()

/** Which records count as revenue when the metric itself does not say. Null = every record. */
function earned(c: Collection): Where {
  const payment = c.fields.find((f) => f.type === 'enum' && /payment|paid/.test(f.key) && f.options.some((o) => EARNED.test(o)))
  const status = fieldOf(c, c.statusField)
  const field = payment ?? status
  if (!field) return null
  const good = field.options.filter((o) => EARNED.test(o))
  const list = good.length ? good : field.options.filter((o) => VOID.test(o))
  if (!list.length) return null
  const col = `lower(COALESCE(${quoteIdent(field.key)}, ''))`
  return {
    sql: `${col} ${good.length ? 'IN' : 'NOT IN'} (${list.map(() => '?').join(', ')})`,
    params: list.map((o) => o.toLowerCase()),
    field: field.key,
    basis: `${good.length ? 'Only' : 'Excludes'} ${list.map(words).join(', ')} records`,
  }
}

/** The metric's own filter, else the revenue rule when it adds up money that was earned. */
function whereFor(c: Collection, m: Pick<Metric, 'key' | 'label' | 'op' | 'field'> & { filter?: Metric['filter'] }): Where {
  const revenue = m.op !== 'count' && fieldOf(c, m.field)?.type === 'money' && REVENUE.test(`${words(m.key)} ${m.label}`)
  const own = filterSql(c, m.filter ?? null)
  if (!own) return revenue ? earned(c) : null
  // "paid" on a status that later moves to "shipped" would take the money away again.
  const movesOn = revenue && m.filter!.field === c.statusField && EARNED.test(String(m.filter!.equals).trim())
  const rule = movesOn ? earned(c) : null
  return rule?.field === m.filter!.field ? rule : { ...own, basis: `Only ${words(String(m.filter!.equals))} records` }
}

function metricValue(db: Db, c: Collection, m: Metric, where: Where): number {
  const table = quoteIdent(c.key)
  const whereSql = where ? ` WHERE ${where.sql}` : ''
  const params = where?.params ?? []
  const field = fieldOf(c, m.field)
  if (m.op === 'count' || !field || !NUMERIC.has(field.type)) {
    const n = Number(db.get(`SELECT COUNT(*) AS v FROM ${table}${whereSql}`, params)?.v ?? 0)
    if (m.format === 'percent' && where) {
      const total = Number(db.get(`SELECT COUNT(*) AS v FROM ${table}`)?.v ?? 0)
      return total ? round((n / total) * 100) : 0
    }
    return n
  }
  const fn = m.op === 'avg' ? 'AVG' : 'SUM'
  return round(Number(db.get(`SELECT ${fn}(${quoteIdent(field.key)}) AS v FROM ${table}${whereSql}`, params)?.v ?? 0))
}

/** The last 14 calendar days in the server's time zone, so an order placed tonight counts as today. */
function dayKeys(now = new Date()): string[] {
  const end = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  return Array.from({ length: DAYS }, (_, i) => new Date(end - (DAYS - 1 - i) * 86_400_000).toISOString().slice(0, 10))
}

function timeseries(db: Db, c: Collection, ch: Chart, where: Where): ChartSeries['points'] {
  const days = dayKeys()
  const field = fieldOf(c, ch.field)
  const agg = ch.op === 'sum' && field && NUMERIC.has(field.type) ? `SUM(${quoteIdent(field.key)})` : 'COUNT(*)'
  const day = `date("created_at", 'localtime')`
  const rows = db.all(`SELECT ${day} AS d, ${agg} AS v FROM ${quoteIdent(c.key)} WHERE ${day} >= ?${where ? ` AND ${where.sql}` : ''} GROUP BY d`, [days[0], ...(where?.params ?? [])])
  const byDay = new Map(rows.map((r) => [String(r.d), Number(r.v ?? 0)]))
  return days.map((d) => ({ x: d, y: round(byDay.get(d) ?? 0) }))
}

function breakdown(db: Db, c: Collection, ch: Chart, where: Where): ChartSeries['points'] {
  const group = fieldOf(c, ch.groupBy) ?? fieldOf(c, c.statusField) ?? c.fields.find((f) => f.type === 'enum')
  if (!group) return []
  const field = fieldOf(c, ch.field)
  const sum = ch.op === 'sum' && field && NUMERIC.has(field.type)
  const table = `${quoteIdent(c.key)}${where ? ` WHERE ${where.sql}` : ''}`
  const params = where?.params ?? []
  const totals = new Map<string, number>()
  const bump = (k: string, v: number) => totals.set(k, (totals.get(k) ?? 0) + v)

  if (group.type === 'tags') {
    const rows = db.all(`SELECT ${quoteIdent(group.key)} AS k${sum ? `, ${quoteIdent(field!.key)} AS v` : ''} FROM ${table}`, params)
    for (const r of rows) {
      let tags: unknown = []
      try { tags = JSON.parse(String(r.k ?? '[]')) } catch { tags = [] }
      for (const t of Array.isArray(tags) ? tags : []) bump(String(t), sum ? Number(r.v ?? 0) : 1)
    }
  } else {
    const agg = sum ? `SUM(${quoteIdent(field!.key)})` : 'COUNT(*)'
    const rows = db.all(`SELECT ${quoteIdent(group.key)} AS k, ${agg} AS v FROM ${table} GROUP BY k`, params)
    for (const r of rows) {
      const k = r.k === null || r.k === undefined || r.k === ''
        ? 'Unspecified'
        : group.type === 'boolean' ? (Number(r.k) ? 'Yes' : 'No') : String(r.k)
      bump(k, Number(r.v ?? 0))
    }
  }

  const ordered: { x: string; y: number }[] = []
  if (group.type === 'enum') {
    for (const o of group.options) { ordered.push({ x: o, y: round(totals.get(o) ?? 0) }); totals.delete(o) }
  }
  const rest = [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([x, y]) => ({ x, y: round(y) }))
  return [...ordered, ...rest].slice(0, 12)
}

export function computeMetrics(projectId: string): MetricsResponse {
  const meta = getMeta(projectId)
  const db = dbFor(projectId)
  if (!meta || !db) return { metrics: [], charts: [] }
  const collections = new Map(meta.blueprint.collections.map((c) => [c.key, c]))

  const metrics: MetricValue[] = (meta.blueprint.metrics || []).map((m) => {
    const c = collections.get(m.collection)
    const where = c ? whereFor(c, m) : null
    let value = 0
    if (c) {
      try { value = metricValue(db, c, m, where) } catch (e) { console.error('[platform] metric failed', m.key, e) }
    }
    return { key: m.key, label: m.label, value, format: m.format, icon: m.icon, ...(where?.basis && m.format === 'money' ? { basis: where.basis } : {}) }
  })

  const charts: ChartSeries[] = (meta.blueprint.charts || []).map((ch) => {
    const c = collections.get(ch.collection)
    let points: ChartSeries['points'] = []
    if (c) {
      // A revenue chart counts the same records as the revenue figure next to it.
      const twin = (meta.blueprint.metrics || []).find((m) => m.op === 'sum' && m.collection === ch.collection && m.field === ch.field && m.filter && REVENUE.test(`${words(m.key)} ${m.label}`))
      const revenue = ch.op === 'sum' && REVENUE.test(`${words(ch.key)} ${ch.label}`)
      const where = whereFor(c, { ...ch, op: ch.op, filter: revenue ? twin?.filter : null })
      try { points = ch.kind === 'breakdown' ? breakdown(db, c, ch, where) : timeseries(db, c, ch, where) } catch (e) { console.error('[platform] chart failed', ch.key, e) }
    }
    return { key: ch.key, label: ch.label, kind: ch.kind, points }
  })

  return { metrics, charts }
}
