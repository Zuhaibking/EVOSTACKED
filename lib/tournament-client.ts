'use client'

import { FragmentSchema, fragmentCodeText } from './schema'
import { CandidateModel, TournamentEvent, VARIANTS, VariantId, Verdict } from './tournament'
import type { CandidateHealth } from './candidate-health'
import type { ExecutionResult } from './types'
import type { ProjectSpec } from './platform/types'
import { DEFAULT_WEIGHTS, type EvidenceMetrics, type EvidenceWeights } from './evidence/types'
import { rankCandidates } from './evidence/score'
import { DeepPartial } from 'ai'
import { useCallback, useEffect, useRef, useState } from 'react'

export type CandidateStatus =
  | 'pending'
  | 'generating'
  | 'done'
  | 'error'
  | 'judging'

export type Candidate = {
  id: VariantId
  label: string
  sigil: string
  status: CandidateStatus
  fragment?: DeepPartial<FragmentSchema>
  error?: string
  // Judge output
  scoreClarity?: number
  scoreFit?: number
  scorePolish?: number
  scoreComposite?: number
  scoreComment?: string
  isWinner?: boolean
  /** Model that produced this candidate (multi-model battle). */
  model?: CandidateModel
  /** Fallback note, e.g. "Gemini 3.5 Flash failed — switched to GPT-4.1." */
  modelNote?: string
  /** Measured preview evidence (POST /api/measure). */
  evidence?: EvidenceMetrics
  /** Why this candidate can no longer win ("Preview failed", "Failed health checks"…). Sticky until it is healthy again. */
  dqReason?: string
  health?: CandidateHealth
  sandboxStatus?: 'starting' | 'ready' | 'error'
  sandboxError?: string
  /** The preview could not be reached. That says nothing about the design, so it is not a failure. */
  sandboxOffline?: boolean
  /** Finished on the server; its source is being fetched again. */
  restoring?: boolean
  runtimeError?: string
  result?: ExecutionResult
}

const initialCandidates = (): Record<VariantId, Candidate> =>
  Object.fromEntries(
    VARIANTS.map((v) => [
      v.id,
      {
        id: v.id,
        label: v.label,
        sigil: v.sigil,
        status: 'pending',
      } as Candidate,
    ]),
  ) as Record<VariantId, Candidate>

export type TournamentSubmitArgs = {
  messages: any[]
  template: any
  model: any
  config: any
  userID?: string
  teamID?: string
  projectID?: string
  runID?: string
  seedCandidates?: Partial<Record<VariantId, FragmentSchema>>
  /** Structured discovery spec; drives the prompt + required working forms. */
  spec?: ProjectSpec | null
  /** Multi-model battle: each design direction runs on a different provider. */
  battle?: boolean
}

export type TournamentResumeArgs = { projectID: string; runID: string }

// ───────────── Winner reconciliation (a broken preview can never stay winner) ─────────────

/** Current reason this candidate cannot win, or null when it is eligible so far. */
export function disqualification(c: Candidate): string | null {
  if (c.status === 'error') return 'Generation failed'
  if (c.sandboxStatus === 'error') return c.sandboxOffline ? null : 'Preview failed'
  if (c.runtimeError) return 'Runtime error in preview'
  if (c.health?.state === 'FAILED') return 'Failed health checks'
  if (c.health?.runtimeStatus === 'failed') return 'Failed runtime check'
  const resultError = (c.result as { error?: unknown } | undefined)?.error
  if (resultError) return 'Preview failed'
  return null
}

/** Positive proof the preview works (clears a sticky DQ after a successful retry). */
function provenHealthy(c: Candidate): boolean {
  if (disqualification(c)) return false
  return c.sandboxStatus === 'ready' || Boolean(c.result && !(c.result as { error?: unknown }).error) || Boolean(c.evidence && c.evidence.errorRate < 1)
}

/**
 * Re-decide the winner. Ineligible candidates (generation/preview/health failure) never keep the crown.
 * Ranking: measured evidence when every eligible candidate has it → judge composite → (provisional
 * verdict, no evidence) first candidate with a proven-healthy preview. Before a verdict exists nothing is crowned.
 */
export function reconcileWinner(
  candidates: Record<VariantId, Candidate>,
  opts: { verdictReady: boolean; weights?: EvidenceWeights },
): Record<VariantId, Candidate> {
  const next = { ...candidates }
  const ids = VARIANTS.map((v) => v.id).filter((id) => next[id])
  // Sticky DQ: set when a failure is observed, cleared only by a proven-healthy preview.
  for (const id of ids) {
    const c = next[id]
    const reason = disqualification(c)
    if (reason && c.status !== 'pending' && c.status !== 'generating') {
      if (c.dqReason !== reason) next[id] = { ...c, dqReason: reason }
    } else if (c.dqReason && provenHealthy(c)) {
      next[id] = { ...c, dqReason: undefined }
    }
  }
  if (!opts.verdictReady) return next
  const eligible = ids.filter((id) => next[id].status === 'done' && !next[id].dqReason && !disqualification(next[id]))
  const current = ids.find((id) => next[id].isWinner) ?? null
  let winner: VariantId | null = null
  if (eligible.length) {
    const withEvidence = eligible.filter((id) => next[id].evidence)
    if (withEvidence.length === eligible.length) {
      const rows = eligible.map((id) => {
        const c = next[id]
        const judge = c.scoreClarity != null && c.scoreFit != null && c.scorePolish != null ? { clarity: c.scoreClarity, fit: c.scoreFit, polish: c.scorePolish } : null
        return { id, evidence: c.evidence!, judge }
      })
      try {
        const ranked = rankCandidates(rows.map((r) => ({ ...r, healthy: true })), opts.weights ?? DEFAULT_WEIGHTS)
        winner = (ranked.find((r) => !r.score.disqualified && eligible.includes(r.id as VariantId))?.id as VariantId | undefined) ?? null
      } catch {
        winner = null // Evidence scoring failed → fall through to the judge composite.
      }
    }
    if (!winner) {
      const scored = eligible.filter((id) => typeof next[id].scoreComposite === 'number')
      if (scored.length) {
        winner = scored.reduce((a, b) => {
          const sa = next[a].scoreComposite!, sb = next[b].scoreComposite!
          return sb > sa || (sb === sa && b === current) ? b : a
        })
      } else if (current && eligible.includes(current)) {
        winner = current
      } else {
        winner = eligible.find((id) => provenHealthy(next[id])) ?? null
      }
    }
  }
  if (winner === current) return next
  for (const id of ids) {
    const should = id === winner
    if (Boolean(next[id].isWinner) !== should) next[id] = { ...next[id], isWinner: should }
  }
  return next
}

const runPath = ({ projectID, runID }: TournamentResumeArgs) =>
  `/api/tournament?${new URLSearchParams({ projectID, runID })}`

export function useTournament() {
  const [candidates, setCandidates] = useState<Record<VariantId, Candidate>>(
    initialCandidates,
  )
  const [verdict, setVerdict] = useState<Verdict | undefined>()
  const [phase, setPhase] = useState<'idle' | 'generating' | 'judging' | 'done'>(
    'idle',
  )
  const [error, setError] = useState<string | undefined>()
  const [runID, setRunID] = useState<string | undefined>()
  const [canResume, setCanResume] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const runRef = useRef<{ projectID?: string; runID: string } | null>(null)
  const verdictRef = useRef<Verdict | undefined>(undefined)
  const [weights, setWeightsState] = useState<EvidenceWeights>(DEFAULT_WEIGHTS)
  const weightsRef = useRef<EvidenceWeights>(DEFAULT_WEIGHTS)
  const settle = useCallback((c: Record<VariantId, Candidate>) => reconcileWinner(c, { verdictReady: Boolean(verdictRef.current), weights: weightsRef.current }), [])

  useEffect(() => () => { abortRef.current?.abort() }, [])

  // Switching workspaces only detaches this browser. The server job keeps running.
  const detach = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
  }, [])

  const reset = useCallback(() => {
    detach()
    runRef.current = null
    setRunID(undefined)
    setCanResume(false)
    setCandidates(initialCandidates())
    verdictRef.current = undefined
    setVerdict(undefined)
    setError(undefined)
    setPhase('idle')
  }, [detach])

  const hydrate = useCallback(
    (snap: {
      candidates: Record<VariantId, Candidate>
      verdict?: Verdict
      phase: 'idle' | 'generating' | 'judging' | 'done'
      runID?: string
      projectID?: string
      /** Unfinished designs are about to be fetched from the server again. */
      restore?: boolean
    }) => {
      detach()
      runRef.current = snap.runID ? { projectID: snap.projectID, runID: snap.runID } : null
      setRunID(snap.runID)
      setCanResume(Boolean(snap.runID))
      let interrupted = false
      const next = { ...snap.candidates }
      for (const id of Object.keys(next) as VariantId[]) {
        let candidate = next[id]
        if (candidate.sandboxStatus === 'starting') {
          candidate = { ...candidate, sandboxStatus: undefined, sandboxError: undefined }
        }
        // Older snapshots settled unfinished work as errors on reload. They can
        // now reconnect; a partial fragment is never proof of completed output.
        if (candidate.status === 'error' && candidate.error === 'interrupted by reload') {
          interrupted = true
          candidate = { ...candidate, status: candidate.fragment ? 'generating' : 'pending', error: undefined }
        }
        if (snap.restore && candidate.status !== 'done' && candidate.error !== 'canceled') {
          interrupted = true
          candidate = { ...candidate, status: 'pending', restoring: true }
        }
        next[id] = candidate
      }
      verdictRef.current = snap.verdict
      setCandidates(settle(next))
      setVerdict(snap.verdict)
      setError(undefined)
      setPhase(interrupted ? 'generating' : snap.phase)
    },
    [detach, settle],
  )

  const stop = useCallback(() => {
    const run = runRef.current
    detach()
    setCanResume(false)
    setCandidates((current) => Object.fromEntries(
      Object.entries(current).map(([id, candidate]) => {
        if (!['pending', 'generating', 'judging'].includes(candidate.status)) return [id, candidate]
        return [id, { ...candidate, status: 'error', error: 'canceled' }]
      }),
    ) as Record<VariantId, Candidate>)
    setPhase('done')
    // Retain the run identity so a canceled snapshot cannot start a fresh job.
    if (run?.projectID) {
      fetch(runPath({ projectID: run.projectID, runID: run.runID }), { method: 'DELETE' }).catch(() => {
        if (runRef.current === run) setError('Could not confirm cancellation with the server.')
      })
    }
  }, [detach])

  const applyEvent = useCallback((evt: TournamentEvent) => {
    if (evt.type === 'candidate_start' || evt.type === 'candidate_chunk' || evt.type === 'candidate_done' || evt.type === 'candidate_error') {
      setCandidates((current) => {
        const candidate = current[evt.id]
        if (!candidate) return current
        // Replayed events describe original model output. A completed local
        // source may already contain inspector edits or a restored version.
        const model = evt.model ?? candidate.model
        if (candidate.status === 'done' && fragmentCodeText(candidate.fragment?.code).trim()) {
          return evt.model && !candidate.model ? { ...current, [evt.id]: { ...candidate, model: evt.model } } : current
        }
        if (evt.type === 'candidate_start') {
          return { ...current, [evt.id]: { ...candidate, status: 'generating', error: undefined, restoring: undefined, model, modelNote: evt.note ?? candidate.modelNote } }
        }
        if (evt.type === 'candidate_chunk' || evt.type === 'candidate_done') {
          return { ...current, [evt.id]: { ...candidate, status: evt.type === 'candidate_done' ? 'done' : 'generating', fragment: evt.fragment, error: undefined, restoring: undefined, model } }
        }
        return settle({ ...current, [evt.id]: { ...candidate, status: 'error', error: evt.error, restoring: undefined, model } })
      })
    } else if (evt.type === 'verdict') {
      verdictRef.current = evt.verdict
      setVerdict(evt.verdict)
      setPhase('judging')
      setCandidates((c) => {
        const next = { ...c }
        const num = (n: number | null | undefined) => (typeof n === 'number' && Number.isFinite(n) ? n : undefined)
        for (const id of Object.keys(next) as VariantId[]) {
          if (next[id].isWinner) next[id] = { ...next[id], isWinner: false }
        }
        for (const score of evt.verdict.scores ?? []) {
          if (next[score.id]) {
            next[score.id] = {
              ...next[score.id],
              scoreClarity: num(score.clarity),
              scoreFit: num(score.fit),
              scorePolish: num(score.polish),
              scoreComposite: num(score.composite),
              scoreComment: score.comment,
              isWinner: score.id === evt.verdict.winnerId,
            }
          }
        }
        // The judge only read source; health/evidence observed so far can still overturn it.
        return settle(next)
      })
    } else if (evt.type === 'tournament_done') {
      setCanResume(false)
      setPhase('done')
    }
  }, [settle])

  const readStream = useCallback(async (res: Response, ctrl: AbortController) => {
    const isCurrent = () => abortRef.current === ctrl && !ctrl.signal.aborted
    if (!res.ok || !res.body) {
      const txt = await res.text().catch(() => '')
      let reason = txt
      try { reason = (JSON.parse(txt) as { error?: string }).error || txt } catch { /* Not JSON: shown as it is. */ }
      throw new Error(reason || `tournament request failed: ${res.status}`)
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let completed = false
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { value, done } = await reader.read()
      if (!isCurrent()) return
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        const dataLine = raw.split('\n').find((line) => line.startsWith('data: '))
        if (!dataLine) continue
        let evt: TournamentEvent
        try { evt = JSON.parse(dataLine.slice(6)) as TournamentEvent } catch { continue }
        if (!isCurrent()) return
        if (evt.type === 'tournament_done') completed = true
        applyEvent(evt)
      }
    }
    if (isCurrent() && !completed) throw new Error('Generation connection closed before completion. Reopen this workspace to reconnect to the saved run.')
  }, [applyEvent])

  const connect = useCallback(async (args: TournamentResumeArgs | TournamentSubmitArgs, fresh: boolean, preserveCompleted = false, quiet = false) => {
    detach()
    const id = args.runID ?? (typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`)
    const run = { projectID: args.projectID, runID: id }
    runRef.current = run
    setRunID(id)
    setError(undefined)
    setPhase('generating')
    if (fresh) {
      setCanResume(false)
      setCandidates((current) => {
        const next = initialCandidates()
        for (const key of Object.keys(next) as VariantId[]) {
          if (preserveCompleted && current[key].status === 'done' && fragmentCodeText(current[key].fragment?.code).trim()) {
            next[key] = current[key].sandboxStatus === 'starting'
              ? { ...current[key], sandboxStatus: undefined, sandboxError: undefined }
              : current[key]
          }
        }
        for (const [candidateID, fragment] of Object.entries((args as TournamentSubmitArgs).seedCandidates ?? {})) {
          if (candidateID in next && fragmentCodeText(fragment?.code).trim()) {
            const key = candidateID as VariantId
            if (next[key].status !== 'done') next[key] = { ...next[key], status: 'done', fragment }
          }
        }
        return next
      })
      verdictRef.current = undefined
      setVerdict(undefined)
      setPhase('generating')
    }
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const isCurrent = () => abortRef.current === ctrl && !ctrl.signal.aborted
    let receivedResponse = false
    try {
      const res = await fetch(fresh ? '/api/tournament' : runPath(args as TournamentResumeArgs), {
        method: fresh ? 'POST' : 'GET',
        ...(fresh ? { body: JSON.stringify({ ...args, runID: id }), headers: { 'Content-Type': 'application/json' } } : {}),
        signal: ctrl.signal,
      })
      receivedResponse = true
      if (!isCurrent()) return
      if (res.status >= 400 && res.status < 500) setCanResume(false)
      else if ((res.ok && res.body) || run.projectID) setCanResume(true)
      await readStream(res, ctrl)
    } catch (e: any) {
      if (!isCurrent() || e?.name === 'AbortError') return
      // A POST can reach the server even when its response headers never reach
      // this tab. Check the saved identity before authorizing another paid run.
      if (!receivedResponse && run.projectID) setCanResume(true)
      const message = e?.message ?? 'tournament failed'
      if (!quiet) setError(message)
      setCandidates((current) => Object.fromEntries(Object.entries(current).map(([candidateID, candidate]) => [candidateID,
        ['pending', 'generating', 'judging'].includes(candidate.status) ? { ...candidate, status: 'error', error: (candidate.restoring && !/no longer available/.test(candidate.error ?? '') && candidate.error) || message, restoring: undefined } : candidate,
      ])) as Record<VariantId, Candidate>)
      setPhase('done')
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null
    }
  }, [detach, readStream])

  const submit = useCallback((args: TournamentSubmitArgs, preserveCompleted = false) => connect(args, true, preserveCompleted), [connect])
  const resume = useCallback((args: TournamentResumeArgs, quiet = false) => connect(args, false, false, quiet), [connect])

  const noteHealth = useCallback((id: VariantId, health: CandidateHealth) => {
    setCandidates((c) => {
      if (!c[id]) return c
      return settle({ ...c, [id]: { ...c[id], health } })
    })
  }, [settle])

  const noteSandbox = useCallback((id: VariantId, update: Partial<Pick<Candidate, 'sandboxStatus' | 'sandboxError' | 'sandboxOffline' | 'runtimeError' | 'result' | 'fragment'>>) => {
    setCandidates((c) => {
      if (!c[id]) return c
      const health = update.result && 'health' in update.result ? update.result.health : c[id].health
      return settle({ ...c, [id]: { ...c[id], ...('sandboxStatus' in update ? { sandboxOffline: undefined } : {}), ...update, health } })
    })
  }, [settle])

  /** Record measured evidence for a candidate and re-rank (evidence beats source-only judging). */
  const noteEvidence = useCallback((id: VariantId, evidence: EvidenceMetrics) => {
    setCandidates((c) => {
      if (!c[id]) return c
      return settle({ ...c, [id]: { ...c[id], evidence } })
    })
  }, [settle])

  /** Re-run winner reconciliation (optionally with new evidence weights from the EvidenceBoard). */
  const reconcile = useCallback((nextWeights?: EvidenceWeights) => {
    if (nextWeights) { weightsRef.current = nextWeights; setWeightsState(nextWeights) }
    setCandidates((c) => settle(c))
  }, [settle])

  const setWeights = useCallback((w: EvidenceWeights) => reconcile(w), [reconcile])

  const winnerId = (Object.values(candidates).find((c) => c.isWinner)?.id ?? null) as VariantId | null

  return {
    candidates,
    verdict,
    phase,
    error,
    runID,
    canResume,
    submit,
    resume,
    detach,
    stop,
    reset,
    hydrate,
    noteHealth,
    noteSandbox,
    noteEvidence,
    reconcileWinner: reconcile,
    winnerId,
    weights,
    setWeights,
  }
}
