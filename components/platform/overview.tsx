'use client'

import { ActivityList } from './activity-feed'
import { AreaChart, DonutChart, Sparkline, formatValue, type ValueFormat } from './charts'
import { apiFetch } from './modules/shared'
import { PlatformIcon } from './platform-icon'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import type { Blueprint, ChartSeries, Collection, MetricValue, MetricsResponse, PlatformEvent } from '@/lib/platform/types'
import { cn } from '@/lib/utils'
import { ArrowDownRight, ArrowRight, ArrowUpRight, Globe, Loader2, FlaskConical, Minus, Plus, RotateCw } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

/* ───────────────────────── metrics fetching (shared with analytics) ───────────────────────── */
export function useMetrics(projectId: string, refreshKey: number) {
  const [data, setData] = useState<MetricsResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let alive = true
    const t = setTimeout(
      async () => {
        try {
          const res = await fetch(`/api/p/${encodeURIComponent(projectId)}/metrics`, { cache: 'no-store' })
          if (!res.ok) throw new Error(`Metrics unavailable (${res.status})`)
          const body = (await res.json()) as MetricsResponse
          if (alive) {
            setData({ metrics: Array.isArray(body.metrics) ? body.metrics : [], charts: Array.isArray(body.charts) ? body.charts : [] })
            setError(null)
          }
        } catch (e) {
          if (alive) setError(e instanceof Error ? e.message : 'Metrics unavailable')
        }
      },
      refreshKey === 0 ? 0 : 450, // debounce bursts of realtime events
    )
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [projectId, refreshKey, attempt])
  return { data, error, loading: !data && !error, retry: () => setAttempt((n) => n + 1) }
}

export function MetricsError({ message, stale, onRetry }: { message: string; stale: boolean; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2 text-xs text-foreground">
      <span>{stale ? `Figures could not be updated and may be out of date. ${message}` : `Figures could not be loaded. ${message}`}</span>
      <button type="button" onClick={onRetry} className="inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <RotateCw className="h-3 w-3" aria-hidden /> Try again
      </button>
    </div>
  )
}

/** What a KPI tile can honestly show besides its value. */
export type KpiContext =
  | { kind: 'trend'; spark: number[]; delta: number | null; isNew: boolean; window: number }
  | { kind: 'share'; part: number; whole: number; label: string }
  | { kind: 'caption'; text: string }
  | null

const sumOf = (ys: number[]) => ys.reduce((a, b) => a + b, 0)

/**
 * Pair a KPI with data that really explains it — never borrow an unrelated series:
 * count → same-collection count series · sum → same-field sum series · avg → sum ÷ count per day ·
 * filtered count → share of the collection (meter).
 */
export function kpiContext(metric: MetricValue, blueprint: Blueprint, charts: ChartSeries[], counts: Record<string, number>): KpiContext {
  const bm = blueprint.metrics.find((m) => m.key === metric.key)
  if (!bm) return null
  const col = blueprint.collections.find((c) => c.key === bm.collection)
  if (bm.filter) {
    const whole = counts[bm.collection] ?? 0
    if (metric.format === 'percent') return { kind: 'share', part: metric.value, whole: 100, label: `of ${col?.label.toLowerCase() ?? 'records'}` }
    if (bm.op === 'count' && whole > 0) return { kind: 'share', part: metric.value, whole, label: col?.label.toLowerCase() ?? 'records' }
    const f = col?.fields.find((x) => x.key === bm.filter!.field)
    return { kind: 'caption', text: `${f?.label ?? bm.filter.field.replace(/_/g, ' ')} · ${bm.filter.equals.replace(/_/g, ' ')}` }
  }
  const series = (op: 'count' | 'sum', field: string | null) => {
    const def = blueprint.charts.find((c) => c.kind === 'timeseries' && c.collection === bm.collection && c.op === op && (op === 'count' || c.field === field))
    const s = def ? charts.find((x) => x.key === def.key) : undefined
    return s && s.points.length >= 4 ? s.points.map((p) => p.y) : null
  }
  let ys: number[] | null = null
  let window = 7
  let cur = 0
  let prev = 0
  if (bm.op === 'avg') {
    const sums = series('sum', bm.field)
    const cnts = series('count', null)
    if (!sums || !cnts || sums.length !== cnts.length) return null
    window = sums.length >= 14 ? 7 : Math.floor(sums.length / 2)
    ys = sums.map((s, i) => (cnts[i] ? s / cnts[i] : 0))
    const avg = (a: number[], b: number[]) => (sumOf(b) ? sumOf(a) / sumOf(b) : 0)
    cur = avg(sums.slice(-window), cnts.slice(-window))
    prev = avg(sums.slice(-window * 2, -window), cnts.slice(-window * 2, -window))
  } else {
    ys = series(bm.op === 'sum' ? 'sum' : 'count', bm.field)
    if (!ys) return null
    window = ys.length >= 14 ? 7 : Math.floor(ys.length / 2)
    cur = sumOf(ys.slice(-window))
    prev = sumOf(ys.slice(-window * 2, -window))
  }
  return { kind: 'trend', spark: ys.slice(-14), delta: prev > 0 ? (cur - prev) / prev : cur > 0 ? null : 0, isNew: prev === 0 && cur > 0, window }
}

/* ───────────────────────── KPI card ───────────────────────── */
export function KpiCard({ metric, context, index = 0 }: { metric: MetricValue; context: KpiContext; index?: number }) {
  const d = context?.kind === 'trend' ? context.delta : null
  const up = typeof d === 'number' && d > 0.0005
  const down = typeof d === 'number' && d < -0.0005
  return (
    <div
      className="group relative overflow-hidden rounded-xl border border-border bg-card p-4 transition-colors hover:border-foreground/15"
      style={{ animationDelay: `${index * 60}ms` }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[13px] text-muted-foreground">{metric.label}</span>
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border bg-background/60 text-muted-foreground transition-colors group-hover:text-foreground">
          <PlatformIcon name={metric.icon} hint={metric.key} className="h-3.5 w-3.5" />
        </span>
      </div>
      <div className="mt-2 text-[26px] font-semibold leading-none tracking-tight text-foreground">
        {formatValue(metric.value, metric.format as ValueFormat)}
      </div>
      {metric.basis && <p className="mt-1.5 truncate text-[11px] text-muted-foreground" title={metric.basis}>{metric.basis}</p>}
      <div className="mt-3 flex min-h-[28px] items-end justify-between gap-3">
        {context?.kind === 'trend' && !context.spark.some((y) => y > 0) && metric.value === 0 ? (
          <span className="pb-0.5 text-[11px] text-muted-foreground">No data yet</span>
        ) : context?.kind === 'trend' ? (
          <>
            <span className="inline-flex items-center gap-1 pb-0.5 text-[11px]">
              <span
                className={cn(
                  'inline-flex items-center gap-0.5 rounded px-1 py-px font-medium tabular',
                  context.isNew || up ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' : down ? 'bg-red-500/10 text-red-600 dark:text-red-400' : 'bg-muted text-muted-foreground',
                )}
              >
                {context.isNew || up ? <ArrowUpRight className="h-3 w-3" /> : down ? <ArrowDownRight className="h-3 w-3" /> : <Minus className="h-3 w-3" />}
                {context.isNew ? 'New' : `${up ? '+' : ''}${((d ?? 0) * 100).toFixed(Math.abs(d ?? 0) >= 0.1 ? 0 : 1)}%`}
              </span>
              <span className="text-muted-foreground">vs prior {context.window}d</span>
            </span>
            <Sparkline points={context.spark} colorIndex={0} height={28} className="w-24 shrink-0" />
          </>
        ) : context?.kind === 'share' ? (
          <div className="w-full pb-0.5">
            <div className="mb-1.5 flex items-center justify-between text-[11px] text-muted-foreground">
              <span>
                {context.whole === 100 && metric.format === 'percent' ? 'Share' : `of ${context.whole.toLocaleString()} ${context.label}`}
              </span>
              <span className="font-mono tabular">{context.whole ? Math.round((context.part / context.whole) * 100) : 0}%</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-brand/15">
              <div className="h-full rounded-full bg-brand transition-[width] duration-700" style={{ width: `${Math.min(100, context.whole ? (context.part / context.whole) * 100 : 0)}%` }} />
            </div>
          </div>
        ) : (
          <span className="inline-flex items-center gap-1.5 pb-0.5 text-[11px] text-muted-foreground/80">
            {context?.kind === 'caption' && !metric.basis && <span className="h-1.5 w-1.5 rounded-full bg-brand/70" aria-hidden />}
            {metric.basis ? 'All time' : context?.kind === 'caption' ? context.text : 'All time'}
          </span>
        )}
      </div>
    </div>
  )
}

export function KpiSkeleton() {
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center justify-between">
        <Skeleton className="h-3.5 w-24 bg-muted" />
        <Skeleton className="h-7 w-7 bg-muted" />
      </div>
      <Skeleton className="mt-3 h-7 w-28 bg-muted" />
      <Skeleton className="mt-4 h-4 w-full bg-muted/70" />
    </div>
  )
}

export function Panel({
  title,
  subtitle,
  action,
  className,
  children,
}: {
  title: string
  subtitle?: string
  action?: React.ReactNode
  className?: string
  children: React.ReactNode
}) {
  return (
    <section className={cn('flex min-w-0 flex-col rounded-xl border border-border bg-card', className)}>
      <header className="flex items-start justify-between gap-3 px-4 pb-2 pt-4">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-medium text-foreground">{title}</h3>
          {subtitle && <p className="mt-0.5 truncate text-xs text-muted-foreground">{subtitle}</p>}
        </div>
        {action}
      </header>
      <div className="min-w-0 flex-1 px-4 pb-4">{children}</div>
    </section>
  )
}

/* ───────────────────────── Overview ───────────────────────── */
export function Overview({
  projectId,
  blueprint,
  counts,
  events,
  freshIds,
  refreshKey,
  onOpenCollection,
  onOpenModule,
  onQuickCreate,
  onLoadSamples,
  onSamplesChanged,
  samplesBusy,
  notify,
}: {
  projectId: string
  blueprint: Blueprint
  counts: Record<string, number>
  events: PlatformEvent[]
  freshIds?: Set<number>
  refreshKey: number
  onOpenCollection: (collection: string) => void
  onOpenModule: (kind: 'activity' | 'analytics') => void
  onQuickCreate: (collection: string) => void
  onLoadSamples: () => void
  onSamplesChanged: () => void
  samplesBusy: boolean
  notify: (t: { title: string; description?: string; tone?: 'success' | 'error' | 'info' }) => void
}) {
  const { data, error, loading, retry } = useMetrics(projectId, refreshKey)
  const [testing, setTesting] = useState<string | null>(null)

  const timeseries = useMemo(() => {
    const ts = data?.charts.filter((c) => c.kind === 'timeseries') ?? []
    // Prefer a revenue-like (sum) series as the hero chart.
    const sumKeys = new Set(blueprint.charts.filter((c) => c.op === 'sum').map((c) => c.key))
    return [...ts].sort((a, b) => Number(sumKeys.has(b.key)) - Number(sumKeys.has(a.key)))[0]
  }, [data, blueprint.charts])
  const breakdown = data?.charts.find((c) => c.kind === 'breakdown')
  const heroDef = timeseries ? blueprint.charts.find((c) => c.key === timeseries.key) : undefined
  const heroFormat: ValueFormat =
    heroDef?.op === 'sum' && heroDef.field && blueprint.collections.find((c) => c.key === heroDef.collection)?.fields.find((f) => f.key === heroDef.field)?.type === 'money'
      ? 'money'
      : 'number'
  const heroTotal = timeseries?.points.reduce((s, p) => s + p.y, 0) ?? 0

  const publicCols = blueprint.collections.filter((c) => c.publicCreate)
  const quickCols = (publicCols.length ? publicCols : blueprint.collections).slice(0, 4)
  const metrics = (data?.metrics ?? []).slice(0, 4)

  const total = Object.values(counts).reduce((sum, n) => sum + n, 0)

  /** One labelled entry through the website's own path: validation, database, workflows, live feed. */
  const sendTest = async (col: Collection) => {
    setTesting(col.key)
    try {
      await apiFetch(`/api/p/${encodeURIComponent(projectId)}/sample`, { method: 'POST', json: { test: col.key } })
      onSamplesChanged()
    } catch (e) {
      notify({ tone: 'error', title: `Couldn't send test ${col.singular.toLowerCase()}`, description: e instanceof Error ? e.message : undefined })
    } finally {
      setTesting(null)
    }
  }

  return (
    <div className="mx-auto w-full max-w-[1400px] space-y-4">
      {total === 0 && (
        <section className="flex flex-col gap-4 rounded-xl border border-dashed border-border bg-card p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <h2 className="text-sm font-medium text-foreground">Your database is empty and ready</h2>
            <p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">
              {publicCols.length
                ? `Submit a form on your website and it appears here. The figures below count only records that are really stored.`
                : 'Create your first record to get started. The figures below count only records that are really stored.'}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            {quickCols[0] && (
              <Button size="sm" className="gap-1.5" onClick={() => onQuickCreate(quickCols[0].key)}>
                <Plus className="h-3.5 w-3.5" aria-hidden /> New {quickCols[0].singular.toLowerCase()}
              </Button>
            )}
            <Button size="sm" variant="outline" className="gap-1.5" disabled={samplesBusy} onClick={onLoadSamples}>
              {samplesBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <FlaskConical className="h-3.5 w-3.5" aria-hidden />}
              Load sample data
            </Button>
          </div>
        </section>
      )}

      {/* KPIs */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {loading
          ? Array.from({ length: 4 }).map((_, i) => <KpiSkeleton key={i} />)
          : metrics.length
            ? metrics.map((m, i) => <KpiCard key={m.key} metric={m} index={i} context={kpiContext(m, blueprint, data?.charts ?? [], counts)} />)
            : blueprint.collections.slice(0, 4).map((c, i) => (
                <KpiCard
                  key={c.key}
                  index={i}
                  context={null}
                  metric={{ key: c.key, label: `Total ${c.label.toLowerCase()}`, value: counts[c.key] ?? 0, format: 'number', icon: c.icon }}
                />
              ))}
      </div>
      {error && <MetricsError message={error} stale={!!data} onRetry={retry} />}

      {/* Charts */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <Panel
          className="lg:col-span-2"
          title={timeseries?.label ?? 'Activity over time'}
          subtitle={timeseries ? `${formatValue(heroTotal, heroFormat)} across the last ${timeseries.points.length} days` : 'Daily volume'}
          action={
            <button
              type="button"
              onClick={() => onOpenModule('analytics')}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Analytics <ArrowRight className="h-3 w-3" />
            </button>
          }
        >
          {loading ? <Skeleton className="h-[232px] w-full bg-muted/60" /> : <AreaChart points={timeseries?.points ?? []} format={heroFormat} height={232} label={timeseries?.label} />}
        </Panel>
        <Panel title={breakdown?.label ?? 'Breakdown'} subtitle={breakdown ? 'Share of total' : 'By status'}>
          {loading ? (
            <div className="flex items-center gap-5 pt-2">
              <Skeleton className="h-[150px] w-[150px] rounded-full bg-muted/60" />
              <div className="flex-1 space-y-2">
                {Array.from({ length: 4 }).map((_, i) => (
                  <Skeleton key={i} className="h-4 w-full bg-muted/60" />
                ))}
              </div>
            </div>
          ) : (
            <DonutChart
              className="h-full pt-1 sm:flex-col sm:items-center xl:flex-row"
              points={breakdown?.points ?? blueprint.collections.map((c) => ({ x: c.label, y: counts[c.key] ?? 0 }))}
              size={136}
              centerLabel={breakdown ? 'Total' : 'Records'}
            />
          )}
        </Panel>
      </div>

      {/* Activity + quick actions */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <Panel
          className="lg:col-span-2"
          title="Recent activity"
          subtitle="Website submissions, edits and automations"
          action={
            <button
              type="button"
              onClick={() => onOpenModule('activity')}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              View all <ArrowRight className="h-3 w-3" />
            </button>
          }
        >
          <ActivityList events={events} blueprint={blueprint} limit={7} onOpenCollection={onOpenCollection} freshIds={freshIds} />
        </Panel>

        <div className="flex min-w-0 flex-col gap-3">
          <Panel title="Quick create" subtitle="Add records straight into your database">
            <div className="grid grid-cols-1 gap-1.5">
              {quickCols.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  onClick={() => onQuickCreate(c.key)}
                  className="group flex items-center gap-3 rounded-lg border border-border bg-background/40 px-3 py-2 text-left transition-colors hover:border-foreground/20 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground group-hover:text-foreground">
                    <PlatformIcon name={c.icon} hint={c.key} className="h-3.5 w-3.5" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium text-foreground">New {c.singular.toLowerCase()}</span>
                    <span className="block truncate text-[11px] text-muted-foreground">
                      {(counts[c.key] ?? 0).toLocaleString()} in {c.label.toLowerCase()}
                    </span>
                  </span>
                  <Plus className="h-3.5 w-3.5 text-muted-foreground group-hover:text-foreground" aria-hidden />
                </button>
              ))}
            </div>
          </Panel>

          {publicCols.length > 0 && (
            <section className="relative overflow-hidden rounded-xl border border-brand-accent/25 bg-gradient-to-br from-brand-accent/[0.08] via-card to-card p-4">
              <div className="flex items-center gap-2">
                <span className="flex h-6 w-6 items-center justify-center rounded-md bg-brand-accent/15 text-brand-accent">
                  <Globe className="h-3.5 w-3.5" aria-hidden />
                </span>
                <h3 className="text-sm font-medium text-foreground">Send a test submission</h3>
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                Sends one entry the way your website does. It is named “Test customer”, counted as sample data, and removed with it.
              </p>
              <div className="mt-3 flex flex-wrap gap-1.5">
                {publicCols.slice(0, 3).map((c) => (
                  <button
                    key={c.key}
                    type="button"
                    disabled={testing !== null}
                    onClick={() => sendTest(c)}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md border border-brand-accent/30 bg-background/60 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-brand-accent/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                  >
                    {testing === c.key ? <Loader2 className="h-3 w-3 animate-spin" /> : <FlaskConical className="h-3 w-3 text-brand-accent" />}
                    Test {c.singular.toLowerCase()}
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  )
}
