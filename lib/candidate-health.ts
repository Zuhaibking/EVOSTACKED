export type HealthState =
  | 'GENERATING'
  | 'VERIFYING'
  | 'REPAIRING'
  | 'INSTALLING_DEPENDENCIES'
  | 'REBUILDING'
  | 'VERIFIED'
  | 'FAILED'
  | 'UNVERIFIED'

export type CandidateHealth = {
  state: HealthState
  buildStatus: 'passed' | 'failed' | 'skipped'
  runtimeStatus: 'passed' | 'failed' | 'skipped'
  dependencyStatus: 'passed' | 'failed' | 'skipped'
  repairAttempts: number
  repaired: boolean
  verified: boolean
  log: string[]
}

export function candidateHealthLabel(
  status: string,
  health?: CandidateHealth,
  sandboxStatus?: 'starting' | 'ready' | 'error',
  offline = false,
): string | null {
  if (sandboxStatus === 'error') return offline ? 'Preview offline' : 'Preview failed'
  if (sandboxStatus === 'starting') return 'Preparing preview'
  if (sandboxStatus === 'ready') return 'Preview ready'
  if (status === 'generating' || status === 'pending' || status === 'judging' || status === 'error') {
    return null
  }
  if (health?.verified) return 'Verified'
  if (health?.state === 'FAILED') return 'Failed'
  if (status === 'done') return 'Unverified'
  return null
}

/** Why a failed candidate failed, from its health log: category, file and the compiler's own line. */
export function healthFailureSummary(log: readonly string[] | undefined): string {
  const lines = Array.isArray(log) ? log.filter((line): line is string => typeof line === 'string') : []
  const last = (tag: string) => {
    const prefix = `[EvoStack][${tag}] `
    const line = [...lines].reverse().find((entry) => entry.startsWith(prefix))
    return line ? line.slice(prefix.length).trim() : ''
  }
  const category = last('ERROR')
  // Logs written before error details existed: keep showing their tail.
  if (!category) return lines.slice(-3).join('\n')
  const file = last('FILE')
  const detail = last('DETAIL')
  const attempts = lines.filter((entry) => entry.startsWith('[EvoStack][REPAIR] Attempt ')).length
  return [
    `${category}${file ? ` in ${file}` : ''}`,
    detail,
    attempts ? `Automatic repair did not fix it after ${attempts} attempt${attempts === 1 ? '' : 's'}.` : '',
  ].filter(Boolean).join('\n')
}
