/**
 * Finished designs on disk, one file per generation run.
 *
 * A run is paid for once. It used to exist only in the memory of the server process until the browser had
 * saved it, so closing the browser early and restarting the server lost it.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { TournamentEvent } from './tournament'

export type SavedRun = { done: boolean; savedAt: number; events: TournamentEvent[] }

/** Beside the project databases (`.data/`, which git ignores). */
function runPath(key: string) {
  const root = process.env.EVOSTACK_PLATFORM_DIR || path.join(process.cwd(), '.data', 'platform')
  return path.join(root, 'runs', `${createHash('sha256').update(key).digest('hex')}.json`)
}

const writing = new Map<string, Promise<void>>()

/** Saves in order per run, and never fails a generation: a read-only disk only costs the extra copy. */
export function saveRun(key: string, run: Omit<SavedRun, 'savedAt'>): Promise<void> {
  const text = JSON.stringify({ ...run, savedAt: Date.now() } satisfies SavedRun)
  const next = (writing.get(key) ?? Promise.resolve()).then(async () => {
    const file = runPath(key)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(`${file}.tmp`, text)
    await rename(`${file}.tmp`, file)
  }).catch((error) => console.warn('[tournament] the run could not be saved to disk:', error instanceof Error ? error.message : error))
  writing.set(key, next)
  void next.then(() => { if (writing.get(key) === next) writing.delete(key) })
  return next
}

export async function loadRun(key: string): Promise<SavedRun | null> {
  await writing.get(key)
  try {
    const run = JSON.parse(await readFile(runPath(key), 'utf8')) as SavedRun
    return Array.isArray(run?.events) ? run : null
  } catch {
    return null
  }
}
